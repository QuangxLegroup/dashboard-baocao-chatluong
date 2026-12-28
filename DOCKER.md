# Chạy Dashboard bằng Docker

## Chuẩn bị

1. Cài Docker Desktop và mở Docker Desktop.
2. Tạo file `.env` từ mẫu:

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```

3. Điền thông tin kết nối trong `.env`. Địa chỉ MES phải truy cập được từ máy chạy Docker; ví dụ trong mạng nội bộ có thể là `http://192.168.0.34:8080/page/orders/operationalTasksList.html`.

## Khởi chạy

Trong thư mục chứa `compose.yaml`, chạy:

```powershell
docker compose up -d --build
```

Mở [http://localhost:5700](http://localhost:5700). Nếu cổng `5700` đã được dùng, đặt `APP_HOST_PORT=5701` trong `.env`, chạy lại Compose rồi mở [http://localhost:5701](http://localhost:5701).

## Theo dõi và cập nhật

```powershell
docker compose logs -f dashboard
docker compose up -d --build
docker compose ps
```

Volume `mes-cache` giữ bản đệm sản lượng qua các lần tạo lại container. Thông tin đăng nhập được đọc từ `.env` lúc khởi động và không được đóng gói vào image.

Để dừng ứng dụng:

```powershell
docker compose down
```
