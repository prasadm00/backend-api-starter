# E-commerce platform

| Folder | What | Docs |
|---|---|---|
| [`be/`](be) | REST API: Express 5, Prisma, PostgreSQL, Redis, BullMQ, Stripe | [`be/README.md`](be/README.md) |
| [`fe/`](fe) | Storefront and admin UI: React, Redux Toolkit, RTK Query | [`fe/README.md`](fe/README.md) |

Local development:

```bash
# Terminal 1: API on :3000
cd be && docker compose up -d db cache && npx prisma migrate deploy && npm run dev

# Terminal 2: UI on :5180 (proxies /api to :3000)
cd fe && npm install && npm run dev
```

Open http://localhost:5180.
