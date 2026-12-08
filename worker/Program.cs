using System.Globalization;
using Npgsql;
using StackExchange.Redis;

var builder = WebApplication.CreateBuilder(args);
string Required(string key) => builder.Configuration[key]
    ?? throw new InvalidOperationException($"Missing environment variable: {key}");
var connection = new NpgsqlConnectionStringBuilder
{
    Host = Required("PGHOST"),
    Port = int.Parse(builder.Configuration["PGPORT"] ?? "5432", CultureInfo.InvariantCulture),
    Database = Required("PGDATABASE"),
    Username = Required("PGUSER"),
    Password = Required("PGPASSWORD"),
    Timeout = 3,
    CommandTimeout = 3
};
builder.Services.AddSingleton(NpgsqlDataSource.Create(connection.ConnectionString));
builder.Services.AddSingleton<VoteWorker>();
builder.Services.AddHostedService(services => services.GetRequiredService<VoteWorker>());
var app = builder.Build();
app.MapGet("/healthz", () => Results.Ok(new { status = "ok" }));
app.MapGet("/readyz", (VoteWorker worker) => worker.IsReady
    ? Results.Ok(new { status = "ready" })
    : Results.Json(new { status = "unavailable" }, statusCode: 503));
await app.RunAsync();

sealed class VoteWorker(
    NpgsqlDataSource dataSource,
    IConfiguration config,
    ILogger<VoteWorker> logger) : BackgroundService
{
    private long lastSuccess;
    public bool IsReady => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
        - Interlocked.Read(ref lastSuccess) < 10000;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var options = new ConfigurationOptions
        {
            AbortOnConnectFail = false,
            ConnectTimeout = 2000,
            AsyncTimeout = 3000,
            Password = config["REDIS_PASSWORD"],
            User = config["REDIS_USER"]
        };
        options.EndPoints.Add(config["REDIS_HOST"] ?? "redis",
            int.Parse(config["REDIS_PORT"] ?? "6379", CultureInfo.InvariantCulture));
        using var redis = await ConnectionMultiplexer.ConnectAsync(options);
        var db = redis.GetDatabase(int.Parse(config["REDIS_DB"] ?? "0", CultureInfo.InvariantCulture));
        var stream = config["VOTE_STREAM"] ?? "votes";
        const string group = "vote-workers";
        var consumer = $"{Environment.MachineName}-{Guid.NewGuid():N}";
        var claimIdle = long.Parse(config["CLAIM_IDLE_MS"] ?? "60000", CultureInfo.InvariantCulture);
        if (claimIdle < 1000) throw new InvalidOperationException("CLAIM_IDLE_MS must be >= 1000");
        RedisValue claimCursor = "0-0";
        var initialized = false;

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (!initialized)
                {
                    await using var schema = dataSource.CreateCommand("""
                        CREATE TABLE IF NOT EXISTS votes (
                            id VARCHAR(255) PRIMARY KEY,
                            vote VARCHAR(1) NOT NULL CHECK (vote IN ('a', 'b')),
                            stream_ms BIGINT NOT NULL DEFAULT 0,
                            stream_seq BIGINT NOT NULL DEFAULT 0
                        );
                        ALTER TABLE votes ADD COLUMN IF NOT EXISTS stream_ms BIGINT NOT NULL DEFAULT 0;
                        ALTER TABLE votes ADD COLUMN IF NOT EXISTS stream_seq BIGINT NOT NULL DEFAULT 0;
                        """);
                    await schema.ExecuteNonQueryAsync(stoppingToken);
                    try
                    {
                        await db.StreamCreateConsumerGroupAsync(stream, group, "0-0", createStream: true);
                    }
                    catch (RedisServerException ex) when (ex.Message.StartsWith("BUSYGROUP", StringComparison.Ordinal))
                    {
                        // Another replica already initialized the group.
                    }
                    initialized = true;
                }

                // Retry this consumer's unacknowledged work before taking new messages.
                var entries = await db.StreamReadGroupAsync(stream, group, consumer, "0-0", count: 16);
                if (entries.Length == 0)
                {
                    // Recover messages left pending by a crashed/replaced replica.
                    var claimed = await db.StreamAutoClaimAsync(stream, group, consumer, claimIdle, claimCursor, count: 16);
                    claimCursor = claimed.NextStartId;
                    entries = claimed.ClaimedEntries;
                }
                if (entries.Length == 0)
                    entries = await db.StreamReadGroupAsync(stream, group, consumer, ">", count: 16);

                foreach (var entry in entries)
                {
                    stoppingToken.ThrowIfCancellationRequested();
                    var fields = entry.Values.ToDictionary(v => v.Name.ToString(), v => v.Value.ToString());
                    if (fields.TryGetValue("voter_id", out var voterId) && voterId.Length is > 0 and <= 255
                        && fields.TryGetValue("vote", out var vote) && vote is "a" or "b")
                    {
                        var version = entry.Id.ToString().Split('-');
                        await using var command = dataSource.CreateCommand("""
                            INSERT INTO votes (id, vote, stream_ms, stream_seq)
                            VALUES ($1, $2, $3, $4)
                            ON CONFLICT (id) DO UPDATE SET
                                vote = EXCLUDED.vote,
                                stream_ms = EXCLUDED.stream_ms,
                                stream_seq = EXCLUDED.stream_seq
                            WHERE (votes.stream_ms, votes.stream_seq)
                                < (EXCLUDED.stream_ms, EXCLUDED.stream_seq)
                            """);
                        command.Parameters.AddWithValue(voterId);
                        command.Parameters.AddWithValue(vote);
                        command.Parameters.AddWithValue(long.Parse(version[0], CultureInfo.InvariantCulture));
                        command.Parameters.AddWithValue(long.Parse(version[1], CultureInfo.InvariantCulture));
                        await command.ExecuteNonQueryAsync(stoppingToken);
                    }
                    else
                    {
                        logger.LogWarning("Discarding invalid stream entry {Id}", entry.Id);
                    }
                    // DB commit precedes ACK. Replay is safe because the upsert is versioned.
                    await db.ScriptEvaluateAsync("""
                        redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
                        return redis.call('XDEL', KEYS[1], ARGV[2])
                        """, [new RedisKey(stream)], [new RedisValue(group), entry.Id]);
                }
                await db.PingAsync();
                await using var ping = dataSource.CreateCommand("SELECT 1");
                await ping.ExecuteScalarAsync(stoppingToken);
                Interlocked.Exchange(ref lastSuccess, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                await Task.Delay(200, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                Interlocked.Exchange(ref lastSuccess, 0);
                initialized = false;
                // Do not log connection strings, passwords or voter IDs.
                logger.LogWarning("Dependencies unavailable ({ErrorType}); pending votes will be retried", ex.GetType().Name);
                try { await Task.Delay(1000, stoppingToken); }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            }
        }
        Interlocked.Exchange(ref lastSuccess, 0);
    }
}
