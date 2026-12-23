## Запуск

```sh
make up
```

Открыть http://localhost:5173. Для остановки использовать `make down`.

## Архитектура

- **Frontend:** React и TypeScript, статические файлы раздаёт Nginx.
- **Backend:** Go, HTTP API и WebSocket, данные хранятся в SQLite.
- **RabbitMQ:** доставка сообщений офлайн-пользователям.

Nginx принимает внешние запросы, отдаёт frontend и проксирует API и WebSocket в backend.
