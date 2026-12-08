(function () {
  'use strict';

  var socket = io({ transports: ['websocket'] });
  var connection = document.getElementById('connection');
  var result = document.getElementById('result');
  var matchup = document.getElementById('matchup');
  var share = document.getElementById('vote-share');
  var teams = {
    a: getTeam('a'),
    b: getTeam('b')
  };

  function getTeam(key) {
    var label = document.getElementById(key + '-label');
    var symbol = document.getElementById(key + '-symbol');
    return {
      label: label,
      symbol: symbol,
      defaultLabel: label.textContent,
      defaultSymbol: symbol.textContent,
      fallbackSymbol: key.toUpperCase(),
      count: document.getElementById(key + '-count'),
      percent: document.getElementById(key + '-percent')
    };
  }

  function setText(element, value) {
    if (element.textContent !== value) {
      element.textContent = value;
    }
  }

  function setConnection(state, label) {
    connection.setAttribute('data-state', state);
    setText(connection, label);
  }

  function setTeamLabel(team, label) {
    setText(team.label, label);
    setText(team.symbol, label === team.defaultLabel ? team.defaultSymbol : team.fallbackSymbol);
  }

  function formatVotes(count) {
    return count.toLocaleString() + (count === 1 ? ' vote' : ' votes');
  }

  function renderTeam(team, count, tenths) {
    setText(team.count, formatVotes(count));
    setText(team.percent, tenths === null ? '—' : (tenths / 10).toFixed(1) + '%');
  }

  socket.on('connect', function () {
    setConnection('waiting', 'Connected · waiting for results');
  });

  socket.on('disconnect', function () {
    setConnection('offline', 'Connection lost · reconnecting');
  });

  socket.on('connect_error', function () {
    setConnection('offline', 'Connecting…');
  });

  socket.on('results-unavailable', function () {
    setConnection('offline', 'Results temporarily unavailable');
  });

  socket.on('poll-options', function (options) {
    setTeamLabel(teams.a, options.a);
    setTeamLabel(teams.b, options.b);
    setText(matchup, options.a + ' vs. ' + options.b);
  });

  socket.on('scores', function (json) {
    var scores = JSON.parse(json);
    var a = parseInt(scores.a, 10) || 0;
    var b = parseInt(scores.b, 10) || 0;
    var total = a + b;
    var aShare = total > 0 ? Math.round(a / total * 1000) : null;
    var bShare = aShare === null ? null : 1000 - aShare;

    renderTeam(teams.a, a, aShare);
    renderTeam(teams.b, b, bShare);
    share.style.setProperty('--a-share', (aShare || 0) / 10 + '%');
    share.setAttribute('data-has-votes', total > 0 ? 'true' : 'false');
    setText(result, total ? formatVotes(total) : 'No votes yet');
    setConnection('live', 'Live');
  });
})();
