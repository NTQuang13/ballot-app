# The Ballot

Ứng dụng bỏ phiếu giữa hai lựa chọn, có trang kết quả cập nhật qua Socket.IO.
Đây là **app repo**: source, Dockerfile, test và GitHub Actions CI. Kustomize, ArgoCD,
Gateway API, HPA và monitoring được quản lý trong config repo riêng.

![Luồng xử lý phiếu bầu](architecture.excalidraw.png)

| Thành phần        | Vai trò                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| [vote](vote/)     | Flask/Gunicorn nhận phiếu và đưa vào Redis Stream.                                   |
| Redis 7.4         | Hàng đợi bền vững với AOF; consumer group theo dõi phiếu chưa được xác nhận.         |
| [worker](worker/) | .NET 10 ghi phiếu vào PostgreSQL rồi ACK; thu hồi phiếu pending của replica đã chết. |
| PostgreSQL 15     | Lưu một phiếu cho mỗi cookie người bỏ phiếu.                                         |
| [result](result/) | Node.js 24 đọc DB và gửi tổng phiếu qua Socket.IO.                                   |

Cả ba app dùng port **8080**, chạy bằng user thường, ghi log ra stdout/stderr,
có `/healthz` và `/readyz`, hỗ trợ dừng bằng SIGTERM.
Không triển khai custom metrics, cert-manager/HTTPS hay Argo Rollouts.

## Chạy local

Yêu cầu Docker Engine và Docker Compose v2 có hỗ trợ `up --wait`.
Script kiểm thử cần Bash và curl trên host.
Từ thư mục `ballot-app` trong workspace này, hoặc thư mục gốc app repo sau khi tách:

```bash
cp .env.example .env
# Sửa POSTGRES_PASSWORD trong .env; không commit file này.
docker compose up --build -d --wait
```

- Trang bỏ phiếu: http://localhost:8080
- Trang kết quả: http://localhost:8081
- Đổi nhãn bằng `OPTION_A` và `OPTION_B` trong `.env`, sau đó chạy lại `docker compose up -d`.
- Tạo 3.000 phiếu mẫu: `docker compose --profile seed run --rm seed`.
- Dừng: `docker compose down`. Volume PostgreSQL và Redis được giữ lại.

Ứng dụng tự retry dependency; không dựa vào thứ tự khởi động của Compose.
Cookie xác định người bỏ phiếu, không phải cơ chế xác thực: cùng cookie đổi lựa chọn
sẽ cập nhật một bản ghi; trình duyệt/cookie mới được tính là người mới.

Nếu đang dùng volume PostgreSQL cũ, đặt `POSTGRES_USER`, `POSTGRES_DB` và
`POSTGRES_PASSWORD` đúng với tài khoản đã khởi tạo. Đổi `.env` không đổi mật khẩu
trong volume hiện có. Worker bổ sung hai cột phiên bản vào bảng `votes` hiện hữu,
không xóa dữ liệu.

Phiên bản cũ dùng Redis List, phiên bản này dùng Redis Stream. Khi nâng cấp instance
đang chạy: dừng nhận phiếu bằng `docker compose stop vote`, để worker cũ xử lý hết
queue (`docker compose exec redis redis-cli LLEN votes` trả về 0), rồi dừng worker/result
trước khi build và khởi động bản mới. Không chạy producer cũ và mới cùng queue.
Không dùng `down -v` với dữ liệu cần giữ.

## Cấu hình runtime cho Kubernetes

| Biến                                   | Dịch vụ        | Mặc định / yêu cầu                                                |
| -------------------------------------- | -------------- | ----------------------------------------------------------------- |
| `OPTION_A`, `OPTION_B`                 | vote, result   | Male, Female; đặt cùng giá trị qua ConfigMap                      |
| `PORT`                                 | vote, result   | 8080                                                              |
| `WEB_CONCURRENCY`                      | vote           | 2 Gunicorn worker                                                 |
| `COOKIE_SECURE`                        | vote           | false; bật khi môi trường cung cấp HTTPS                          |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_DB` | vote, worker   | redis, 6379, 0                                                    |
| `REDIS_USER`, `REDIS_PASSWORD`         | vote, worker   | Không xác thực mặc định; password lấy từ Secret nếu bật Redis ACL |
| `VOTE_STREAM`                          | vote, worker   | votes; phải khớp giữa hai dịch vụ                                 |
| `PGHOST`, `PGPORT`                     | result, worker | Worker yêu cầu host; port 5432. Đặt rõ cả hai trong ConfigMap     |
| `PGDATABASE`, `PGUSER`, `PGPASSWORD`   | result, worker | Đặt rõ; password lấy từ Secret; worker yêu cầu đủ ba biến         |
| `CLAIM_IDLE_MS`                        | worker         | 60000; thời gian trước khi thu hồi phiếu pending                  |
| `ASPNETCORE_HTTP_PORTS`                | worker         | 8080 trong image                                                  |

Code không chứa mật khẩu DB. Compose đọc mật khẩu local từ `.env`.
Trên Kubernetes, tạo Secret qua quy trình của môi trường; không commit giá trị thật.
Redis chưa bật TLS/ACL trong cấu hình local; nếu bật ACL ở cluster, cấu hình cùng
tài khoản cho Redis và hai app.

| Endpoint                 | Ý nghĩa                                                     |
| ------------------------ | ----------------------------------------------------------- |
| `GET /healthz`           | Tiến trình còn hoạt động; không phụ thuộc Redis/DB          |
| `GET /readyz` của vote   | Redis truy cập được                                         |
| `GET /readyz` của worker | Redis/DB hoạt động và vòng xử lý thành công gần đây         |
| `GET /readyz` của result | Bảng votes truy cập được và vòng đọc kết quả đang hoạt động |

Dùng HTTP probe trên port 8080; startup/liveness gọi `/healthz`, readiness gọi `/readyz`.
Có thể bắt đầu với periodSeconds 5, timeoutSeconds 5 và startup failureThreshold 30.
Đặt `terminationGracePeriodSeconds: 30`. HPA cần resource requests và Metrics Server;
hai phần này nằm ở config repo/cluster.

Result dùng WebSocket-only nên không yêu cầu sticky session khi tăng replica.
Gateway phải chuyển tiếp WebSocket cho `/socket.io/`; ưu tiên hai hostname riêng cho
vote và result, route mỗi hostname từ `/`. App chưa hỗ trợ đặt sau path prefix.

## Độ bền và xử lý lại phiếu

Producer XADD phiếu vào stream. Worker dùng consumer group `vote-workers`,
ghi DB bằng upsert rồi mới ACK và xóa entry đã xử lý. Worker chết trước ACK
thì replica khác thu hồi entry sau `CLAIM_IDLE_MS`; ACK thất bại thì có thể xử lý lại.
Stream ID được lưu cùng phiếu để lần xử lý lại cũ không ghi đè lựa chọn mới hơn,
kể cả khi nhiều replica xử lý đồng thời.

Bảo đảm này là **at-least-once** khi Redis/DB còn dữ liệu bền vững.
Compose bật Redis AOF `appendfsync always` và volume cho cả Redis/DB.
Trên Kubernetes cần PVC và cấu hình lưu trữ tương ứng. Mất volume Redis vẫn có thể
mất phiếu chưa ghi DB; volume không thay thế backup.
Stream là queue, không phải lịch sử audit; entry đã ACK được xóa.

## Kiểm thử

```bash
bash scripts/test.sh
```

Script chạy trong Compose project riêng và **chỉ xóa volume test do nó tạo**.
Script bỏ qua `.env` local, dùng cấu hình test riêng qua biến môi trường.
Port test mặc định 18080/18081; có thể đổi bằng `VOTE_PORT`/`RESULT_PORT`.
Không cần cài Python, Node hay .NET trên host cho các bài test app.

Bộ test gồm validation và cookie của vote, health/readiness, Socket.IO,
luồng HTTP → Redis → worker → PostgreSQL → kết quả, cùng cookie đổi lựa chọn,
thu hồi phiếu của worker chết, thứ tự phiếu khi replay, DB ngừng hoạt động,
worker restart và Redis/PostgreSQL restart.
Mỗi lần chạy tạo dữ liệu test riêng; không chạy integration test vào DB production.

## CI và cập nhật GitOps

Workflow [`.github/workflows/ci.yaml`](.github/workflows/ci.yaml) chạy bộ test
Compose khi mở/cập nhật pull request vào `main` và khi push lên `main`.
Push lên `main` hoặc chạy thủ công trên `main` sẽ tiếp tục build/push ba image
`vote`, `worker`, `result` lên GHCR, rồi cập nhật `overlays/dev/kustomization.yaml`
trong [ballot-config](https://github.com/NTQuang13/ballot-config).
Argo CD theo dõi config repo và triển khai lên kind. Staging được promote riêng
bằng cách chọn image đã kiểm tra ở dev; workflow không cập nhật staging.

Thiết lập trước khi chạy:

- Tạo fine-grained PAT chỉ chọn repo `ballot-config`, quyền **Contents: Read and write**,
  lưu trong **ballot-app → Settings → Secrets and variables → Actions** với tên
  `CONFIG_REPO_TOKEN`. Không đưa token vào source hoặc manifest.
- Push GHCR dùng `GITHUB_TOKEN` tự cấp với quyền `packages: write` của job publish.
  Sau lần publish đầu, chuyển ba package `ballot-vote`, `ballot-worker`,
  `ballot-result` thành **Public** nếu muốn kind pull không cần credentials.
  Package mới mặc định private, nên lần đồng bộ đầu có thể tạm `ImagePullBackOff`
  cho tới khi đổi visibility. Nếu giữ private, phải cấu hình `imagePullSecrets`
  trong từng namespace và tham chiếu từ Pod.
- Config repo phải cho phép token push vào `main`. Nếu branch rule yêu cầu PR,
  cần đổi bước cập nhật config thành tạo PR.
- Cluster cần truy cập được `ghcr.io`; namespace, Secret DB và Argo CD chuẩn bị
  theo README của config repo. Build hiện dùng `linux/amd64` cho kind trên máy x86_64.

Tag có dạng `sha-<commit-sha>-<run-id>-<attempt-tạo-tag>`, được tạo sau khi test
thành công và truyền bằng job output cho cả publish lẫn update-config.
**Re-run failed jobs** giữ output của job test đã thành công, vì vậy các image
vẫn dùng cùng tag. **Re-run all jobs** tạo tag mới. Cả ba job publish phải thành
công trước khi cập nhật dev; chạy lại workflow của commit cũ sẽ bỏ qua cập nhật
nếu `main` đã có commit mới.

GitHub runner `ubuntu-24.04` cung cấp Docker/Compose, GitHub CLI và Kustomize.
Cache Buildx tách theo service. CI chỉ render manifest, không kết nối cluster
và không cần kubeconfig hoặc mật khẩu DB thật.

### AWS ECR qua OIDC

Workflow vẫn mặc định GHCR/kind. Để deploy AWS, đặt repository Variables:
`REGISTRY_PROVIDER=ecr`, `AWS_REGION=ap-southeast-2`, `ECR_REGISTRY` bằng output
Terraform và `AWS_ROLE_ARN` bằng output `github_actions_role_arn`.
Job publish dùng OIDC (`id-token: write`) và ECR login, không dùng AWS access key.
IAM role chỉ được push ba repository và chỉ cho app/main assume role.

Khi chọn ECR, CI cập nhật `overlays/aws/dev/kustomization.yaml` trong config repo;
kind `overlays/dev` và cả hai staging không đổi. Giữ `CONFIG_REPO_TOKEN` như trên.
Bỏ `REGISTRY_PROVIDER` hoặc đặt `ghcr` để quay lại pipeline local.
Xem mục **13. AWS: Terraform, EKS và ECR** trong
[README config repo](https://github.com/NTQuang13/ballot-config#13-aws-terraform-eks-và-ecr)
để dựng hạ tầng, bootstrap image và cấu hình GitHub Variables trước lần chạy ECR đầu.

Tham khảo: [GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry),
[chạy lại workflow và job](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
