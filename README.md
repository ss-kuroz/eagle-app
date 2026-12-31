# eagle-app

Plugin cho [Eagle](https://eagle.cool).

- [Video Downloader Kuro](https://github.com/ss-kuroz/video-downloader-kuro/releases) tích hợp ReDownload từ phiên bản 3.1.2. Chọn mục có URL trong Eagle rồi mở **Video Downloader Kuro → ReDownload → Tải lại mục đã chọn**. Plugin kiểm tra video trước khi thay file và cập nhật Title, Notes nếu nguồn có dữ liệu.
- `split video into gifs/`: cắt video theo cảnh thành GIF
- `video scene picker/`: lấy ảnh từng cảnh trong video
- `view-share/`, `view-share-folder/`: share folder Eagle thành trang web
- `view-share-store/`, `view-share-worker/`: server và web cho View Share

Cần FFmpeg.

## Dev

Eagle → Plugins → Developer options → Import local project.

View Share đọc cấu hình từ `.env` ở thư mục cha:

```
EAGLE_VIEW_SHARE_TOKEN=
EAGLE_VIEW_SHARE_URL=
EAGLE_VIEW_SHARE_STORE_URL=
EAGLE_VIEW_SHARE_SSH_HOST=
EAGLE_VIEW_SHARE_VPC_SERVICE_ID=
```

Sửa `view-share/js/` xong thì chạy `node scripts/sync-shared.mjs`.
