# eagle-app

Plugin cho [Eagle](https://eagle.cool) (Plugin API: https://developer.eagle.cool/plugin-api).

## Split video into GIFs (`split video into gifs/`)

Tự detect cut (chuyển cảnh) của video đang chọn trong Eagle, rồi xuất mỗi shot
thành một GIF và import ngược vào library.

1. Mở plugin rồi chọn video trong Eagle. Plugin poll selection mỗi 1 s và **tự
   detect** khi mở/khi đổi video (tắt bằng **Tự detect khi mở**). Kết quả cache
   theo item trong phiên; chọn lại video cũ là hiện ngay.
2. Lưới shot: bấm để chọn/bỏ; **hover để play GIF preview** (240 px, 10 fps, tối
   đa 6 s/shot; tạo nền 2 luồng, shot đang hover được ưu tiên; ▶ = đã sẵn).
3. **Convert → GIF & import** — mỗi shot một palette riêng (`palettegen
   stats_mode=diff` + `paletteuse`), loop vô hạn, bỏ ~1 frame cuối để không dính
   frame đầu của shot kế. GIF được `eagle.item.addFromPath` vào folder
   `<tên video> – GIFs` (con của folder gốc) hoặc cùng folder với video, mang tag
   của video + `auto-cut-gif`, annotation ghi mốc thời gian.

### Detect cut

`core.analyzeScenes` giải mã toàn bộ video ở 96×54 (rawvideo qua stdout,
`-hwaccel auto`, tự lùi về CPU) và lưu điểm từng frame; `core.pickCuts` chọn cut
từ đó nên **kéo Độ nhạy là cập nhật ngay**, không giải mã lại.

- Điểm chính là độ khác lưới thô 16×9 (S+V trung bình mỗi ô) — nhiễu nén và
  "nhịp" keyframe của video nén nặng triệt tiêu trong ô, cut thật thì không.
- Ngưỡng tương đối theo median điểm của chính video + phải là đỉnh cục bộ gấp N
  lần trung bình ±3 frame; điểm rất cao luôn là cut; fade qua đen → cut giữa đoạn đen.

Đo (độ nhạy mặc định 60): ghép 8 đoạn từ footage 4K cùng bối cảnh (cut ở 2.5 /
4.5 / 6.5 / 9.5 / 11.0 jump cut cùng clip / 13.0 / 15.5) → bắt đủ 7/7; filter
`scene` cũ ở 0.3 bắt 0/7. 5 clip 4K liền mạch không cut → 0 cut giả kể cả ở độ
nhạy 90. Video meme nén nặng 400×226: cũ 0 cut, mới đúng 3 cut thật (bản điểm
theo pixel từng bắt nhầm 6 nhịp keyframe). Chưa bắt dissolve (cross-fade).

| | Mặc định | Ý nghĩa |
|---|---|---|
| Độ nhạy cut | 60 | 0–100; cao = bắt nhiều cut hơn (cả jump cut cùng bối cảnh) |
| Shot tối thiểu | 0.5 s | shot ngắn hơn bị gộp vào shot trước |
| GIF dài tối đa | 0 (tắt) | shot dài hơn bị chia đều |
| FPS / Rộng | 12 / 480 px | rộng 0 = giữ gốc |
| Dither | bayer | `sierra2_4a` mịn hơn nhưng file lớn hơn |

Thiết lập lưu vào localStorage.

**FFmpeg** (`js/ffmpeg-locate.js`, bản copy giống hệt ở cả ba plugin): thử
`eagle.extraModule.ffmpeg`, rồi thư mục FFmpeg Dependency Plugin của Eagle
(`%APPDATA%\Eagle\Plugins\ffmpeg-win-x64\`), rồi PATH và vài vị trí cài phổ biến;
mỗi ứng viên được chạy thử `-version`. Eagle mở từ GUI không có PATH của shell, và
`extraModule` không trả path theo cách docs mô tả — nên bước thư mục plugin là bước
thực sự tìm ra. Không tìm thấy thì rê chuột vào thông báo đỏ để xem đã thử đâu.

### Cấu trúc

- `js/core.js` — ffmpeg/ffprobe thuần Node (probe, analyzeScenes, pickCuts,
  buildSegments, extractFrame, makeGif), CommonJS, test được ngoài Eagle.
- `js/ffmpeg-locate.js` — tìm ffmpeg/ffprobe.
- `js/plugin.js` — UI + Eagle API.

## Video Scene Picker (`video scene picker/`)

Chọn video trong Eagle là plugin tự detect cut và hiện một ảnh cho mỗi scene;
chọn ảnh muốn giữ rồi import ngược vào library dưới dạng ảnh full-res.

1. Mở plugin, rồi chọn video trong Eagle. Plugin poll selection mỗi 0,8 s. Khi
   tập video đổi thì nó tự detect (tắt bằng **Tự detect khi chọn video**; bấm
   **↻** để đọc lại bằng tay). Nếu chuyển sang chọn file không phải video, kết
   quả đang xem vẫn được giữ.
2. Lưới scene: **click** để chọn/bỏ, **Shift+click** để chọn một dải,
   **double-click** để xem lớn (←/→ chuyển scene, Space chọn/bỏ, Esc đóng).
3. **Import N ảnh vào Eagle**: mỗi ảnh là frame full-res tại đúng thời điểm của
   preview, được `eagle.item.addFromPath` vào folder `<tên video> – Scenes`
   (folder con của folder gốc; folder có sẵn thì dùng lại) hoặc vào cùng folder
   với video. Ảnh mang tag của video + `video-scene`, annotation ghi số scene và
   mốc thời gian.

Kết quả detect được cache theo item trong phiên. Chọn lại video cũ thì hiện ngay,
giữ nguyên ảnh đã chọn và đã import. Đổi **Scene tối thiểu** hoặc **Lấy frame**
chỉ dựng lại preview; đổi **Độ nhạy cut** thì detect lại. Thiết lập được lưu vào
localStorage.

| | Mặc định | Ý nghĩa |
|---|---|---|
| Độ nhạy cut | 0.30 | ngưỡng scene score; thấp hơn = bắt nhiều cut hơn |
| Scene tối thiểu | 0.5 s | scene ngắn hơn bị gộp vào scene trước |
| Lấy frame | giữa scene | `đầu`/`cuối` lùi vào 3 frame để tránh frame chuyển cảnh |
| Định dạng | PNG | JPG (`-q:v 2`) / WebP (quality 92) |

Cấu trúc giống plugin trên: `js/core.js` là phần ffmpeg thuần Node (bản copy có
chỉnh, vì mỗi plugin phải tự chứa), còn `js/plugin.js` lo UI và Eagle API.

## View Share (`view-share/` + `view-share-folder/` + `view-share-store/` + `view-share-worker/`)

Share folder Eagle thành một trang web. Ai có link `…/s/<mã>` đều xem được trên mọi
thiết bị mà không cần cài Eagle. File nằm trên **server** (`view-share-store/`,
`/var/lib/eagle-view-share`): plugin upload thẳng vào đó qua Tailscale. PC và server cùng
LAN nên đo được ~334 Mbit/s, so với ~1,5 Mbit/s khi upload lên Cloudflare. Người xem vào
Worker `eagle-view-share` (`view-share-worker/`); Worker đọc kho qua Cloudflare Tunnel
và cache ở edge. Hệ quả: server tắt thì link không xem được, và lúc share máy này phải có
Tailscale.
Gồm hai plugin, import cả hai:

- **Share folder** (`view-share-folder/`): chọn folder ở sidebar, bấm plugin là share
  folder đó ngay, bật Live sync, copy link. Folder đã có share thì đồng bộ lại và trả
  lại đúng link cũ.
- **View Share** (`view-share/`, background service): tự chạy khi mở Eagle và giữ Live
  sync. Bấm icon là mở màn quản lý: danh sách share (dung lượng trên server, Live bật/tắt,
  Đồng bộ, **Ngừng share** = xoá trên server), upload dở, mặc định khi share, và share
  folder đang chọn kèm tiêu đề riêng hoặc mật khẩu.

**Không có mục trong menu chuột phải của folder**: Eagle 4.0 không cho plugin thêm mục
vào menu đó (menu folder chỉ có Rename/Export/Password…; Plugin API cũng không có hook
này). Gần nhất là: click chọn folder → bấm **Share folder** trong thanh plugin, hoặc
gán phím tắt tại Eagle → Preferences → Shortcuts → Plugin.

**Cấu hình (không nằm trong repo)**: repo không chứa token, địa chỉ server, ID Cloudflare
hay tên máy nào. Mọi giá trị đó nằm trong một file `.env` ở thư mục cha của plugin; plugin,
CLI và script deploy tự tìm file này:

| Biến | Dùng cho |
|---|---|
| `EAGLE_VIEW_SHARE_TOKEN` | token chung: plugin ↔ kho, Worker ↔ kho (≥ 24 ký tự, ngẫu nhiên) |
| `EAGLE_VIEW_SHARE_URL` | Worker công khai, vd `https://eagle-view-share.<subdomain>.workers.dev` |
| `EAGLE_VIEW_SHARE_STORE_URL` | kho trên server qua mạng riêng, vd `http://<server-tailscale-ip>:8791` |
| `EAGLE_VIEW_SHARE_SSH_HOST` | alias ssh (root) để `view-share-store/scripts/deploy.mjs` cài kho |
| `EAGLE_VIEW_SHARE_VPC_SERVICE_ID` | id Workers VPC service tới kho; `npm run setup` sinh `wrangler.deploy.jsonc` (gitignored) |

Máy không có `.env` thì nhập token và hai địa chỉ trong View Share → **Kết nối**; chúng được
lưu ở `%APPDATA%\eagle-view-share\settings.json`, dùng chung cho cả hai plugin cùng với
"Mặc định khi share".

**Live sync** (`js/live-sync.js`): chỉ chạy khi Eagle đang mở và View Share đã được
import/bật, và chỉ áp dụng cho share có Live bật thuộc library đang mở. Mỗi 15 s, plugin
chụp lại cây folder + metadata item (tên, tag, ghi chú, sao, file đổi…) rồi băm. Lần đầu
sau khi mở Eagle luôn đồng bộ một lần để bắt kịp thay đổi lúc Eagle tắt. Về sau, khi chữ
ký đổi thì đợi thêm một lượt cho ổn định (tránh upload dở khi đang import hàng loạt),
nên trang cập nhật chậm khoảng 15–30 s cộng thời gian upload. Đổi tên folder thì tiêu
đề trang đổi theo, trừ khi đã đặt tiêu đề riêng. Share mới từ plugin Share folder được
View Share nhận trong ≤ 60 s. Mỗi lúc chỉ có một publish chạy (tay hoặc live).

**Ngừng share & dọn kho**: **Ngừng share** (trong danh sách, hoặc cạnh nút share khi
đang chọn folder đó) xoá trang và **mọi file của share trên server**, link trả 404 (sau ≤ 5 s), folder
trong Eagle giữ nguyên. Publish lỗi hoặc bấm Huỷ thì plugin dừng mọi upload rồi tự dọn
kho: share mới thì xoá sạch, share cũ thì chỉ xoá file vừa upload thêm. Phần còn sót
(mất mạng lúc dọn, tắt Eagle giữa chừng) hiện thành dòng viền đứt **Upload dở** kèm nút
**Dọn upload dở**; chỉ bấm khi không có máy nào đang publish. File upload bị ngắt giữa
chừng nằm ở `tmp/` của kho và tự xoá sau 24 h.

| Tuỳ chọn | Mặc định | Ý nghĩa |
|---|---|---|
| Gồm folder con | bật | giữ nguyên cây folder; trang xem có breadcrumb + thẻ folder |
| Upload file gốc, tối đa | bật, 200 MB | file lớn hơn ngưỡng chỉ có thumbnail/preview (0 = không giới hạn) |
| Live sync | bật | tự cập nhật trang khi folder đổi |
| Video preview MP4 | bật (cần FFmpeg) | video trình duyệt không phát được → H.264 ≤720p |
| Mật khẩu | tắt | đặt trong View Share; để trống khi cập nhật = giữ, bỏ tick = gỡ |

**Video preview**: thư viện VFX phần lớn là `.mov` MJPEG/PNG có alpha, nên Chrome
và Safari trên điện thoại không phát được. Plugin dùng ffprobe để kiểm. Video nào
không phải H.264/VP9/AV1 yuv420p trong mp4/webm/mov, hoặc mọi video khi tắt file
gốc, được transcode thành `preview.mp4` (H.264 CRF 24, faststart, alpha premultiply
lên nền đen). Kết quả được nhớ theo version, nên lần cập nhật sau không probe hay
transcode lại. Đo trên folder Fire (17 `.mov`, 1,4 GB): preview + thumbnail chỉ
13,4 MB. Publish lên server cả file gốc lẫn preview (1,47 GB) mất 44 s, tính cả thời
gian transcode.

**Trang xem**: lưới justified theo tỉ lệ ảnh, tìm theo tên/tag/ghi chú (không dấu
cũng được), lọc theo tag, sắp xếp, "Gồm folder con". Lightbox dùng ←/→, vuốt trên
điện thoại, vuốt xuống để đóng, nút Back cũng đóng được. Ảnh hiện thumbnail trước
luôn vừa màn hình theo tỉ lệ (phóng to cả file nhỏ), hiện thumbnail mờ rồi đổi tại chỗ sang bản gốc rõ, khung không nhảy; bấm để zoom (kích thước gốc, tối thiểu 2×). GIF trong lưới phát khi rê chuột trên máy tính. Video/audio phát ngay; PDF mở tab mới; định
dạng khác (PSD, AEP, font…) hiện thumbnail kèm nút tải. Link có OG preview (tiêu đề
+ ảnh đầu) khi gửi qua Zalo/Messenger; share có mật khẩu thì không lộ ảnh.

Cấu trúc: `view-share/js/` là nguồn của `publish.js` (thuần Node: manifest, diff,
upload multipart, preview), `eagle-share.js` (snapshot Eagle, chữ ký, shareFolder),
`settings.js`, `ffmpeg-locate.js`. Bốn file này được copy sang `view-share-folder/js/`
bằng `node scripts/sync-shared.mjs` (test kiểm bản copy có khớp nguồn không). Còn lại:
`live-sync.js` + `plugin.js` (manager) · `view-share-folder/js/plugin.js` · `view-share-worker/`
(Worker, trang xem, CLI publish từ library trên đĩa, test E2E). Deploy và chi tiết
API xem `view-share-worker/README.md`.

## Cài để dev

Eagle → Plugins → Developer options → Import local project → chọn thư mục
`split video into gifs`, `video scene picker`, `view-share` và `view-share-folder`. Bật `"devTools": true` trong `manifest.json` để debug.
