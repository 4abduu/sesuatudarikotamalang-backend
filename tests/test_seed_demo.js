// Jalankan: node --require tsx/cjs tests/test_seed_demo.js [tanggal-ISO]
// Prisma diganti seluruhnya dengan penyimpanan memori: tidak membaca env atau mengakses database.
const assert = require("node:assert/strict");
const Module = require("node:module");
const bcrypt = require("bcrypt");
const RealDate = Date;
const now = new RealDate(process.argv[2] || "2026-12-04T05:00:00Z");
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now.getTime()])); }
  static now() { return now.getTime(); }
};

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === "@prisma/client") return { Prisma: { JsonNull: null }, PrismaClient: class {} };
  return originalLoad.call(this, name, ...args);
};
const { runSeed } = require("../prisma/seed.ts");
Module._load = originalLoad;

process.env.NODE_ENV = "test";
process.env.SEED_ADMIN_EMAIL = "admin@example.test";
process.env.SEED_ADMIN_PASSWORD = "test-admin-password";
process.env.SEED_DEMO_PASSWORD = "test-demo-password";
for (const key of ["SEED_DEMO_ADMIN_EMAIL", "SEED_PRACTITIONER_ADMIN_EMAIL", "SEED_BUYER_EMAIL", "SEED_DEMO_CREATOR_EMAIL", "SEED_WEEKLY_OFF_DAY"]) delete process.env[key];

function memoryClient() {
  const rows = {};
  let deletes = 0;
  const client = new Proxy({}, { get(_, model) {
    rows[model] ||= [];
    return {
      deleteMany: async () => { deletes++; rows[model] = []; },
      create: async ({ data }) => { const row = { id: `${model}-${rows[model].length}`, ...data }; rows[model].push(row); return row; },
      createMany: async ({ data }) => { rows[model].push(...data); },
      update: async ({ where, data }) => Object.assign(rows[model].find((row) => row.id === where.id), data),
      findFirst: async () => rows[model][0] || null,
      findUnique: async () => rows[model][0] || null,
      findMany: async ({ where }) => {
        if (model === "artisan") return rows.artisan.filter((a) => a.status === "aktif" && !a.isOfficial).map((a) => ({ ...a,
          products: rows.product.filter((p) => p.artisanId === a.id).map((p) => ({ ...p, variants: rows.productVariant.filter((v) => v.productId === p.id) })),
        }));
        assert.equal(model, "orderItem");
        return rows.orderItem.map((item) => ({ ...item,
          order: rows.order.find((o) => o.id === item.orderId), product: rows.product.find((p) => p.id === item.productId),
          variant: rows.productVariant.find((v) => v.id === item.variantId),
        })).filter((item) => item.order.status === "selesai" && item.order.completedAt >= where.order.completedAt.gte && item.order.completedAt < where.order.completedAt.lt
          && !rows.artisan.find((a) => a.id === item.product.artisanId).isOfficial);
      },
    };
  } });
  return { client, rows, get deletes() { return deletes; } };
}

(async () => {
  const db = memoryClient();
  const summary = await runSeed(db.client);
  const r = db.rows;
  assert(summary.users === 66);
  assert(summary.products >= 62);
  assert(summary.orders >= 300 && summary.orders <= 600);
  assert(summary.reports >= 4);
  assert.equal(new Set(r.user.map((u) => u.email.toLowerCase())).size, r.user.length);
  const practitioner = r.user.find((u) => u.email === "demopraktisi@adminsdkm.com");
  assert.equal(practitioner.role, "admin");
  assert(await bcrypt.compare(process.env.SEED_ADMIN_PASSWORD, practitioner.passwordHash));
  assert(await bcrypt.compare(process.env.SEED_DEMO_PASSWORD, r.user.find((u) => u.id === "seed-user-demo-admin").passwordHash));
  const day = (d) => new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10);
  const today = day(now);
  for (const order of r.order) {
    assert(order.createdAt <= now, `createdAt masa depan: ${order.id}`);
    const delta = (new Date(order.pickupDate).getTime() - new Date(`${day(order.createdAt)}T00:00:00Z`).getTime()) / 86400000;
    assert(delta >= 0 && delta <= 14, `pickup di luar jendela: ${order.id} (${delta})`);
    const items = r.orderItem.filter((i) => i.orderId === order.id);
    assert.equal(items.reduce((sum, i) => sum + i.quantity * i.priceSnapshot, 0), order.totalAmount);
  }
  const future = r.order.filter((o) => o.pickupDate.toISOString().slice(0, 10) > today && o.status === "lunas");
  assert(r.payment.every((p) => !p.paidAt || p.paidAt <= now), "pembayaran di masa depan");
  assert(future.length >= 24);
  for (let offset = 1; offset <= 14; offset++) {
    const date = new Date(new Date(`${today}T00:00:00Z`).getTime() + offset * 86400000);
    const iso = date.toISOString().slice(0, 10);
    const closed = r.appSettings[0].weeklyOffDays.includes(date.getUTCDay() || 7) || r.pickupHoliday.some((h) => date >= h.startDate && date <= h.endDate);
    // Tepat tengah malam, hari ke-14 belum bisa dipesan oleh transaksi yang dibuat kemarin.
    if (!closed && offset <= (day(new Date(now.getTime() - 15 * 60000)) === today ? 14 : 13)) {
      assert(future.filter((o) => o.pickupDate.toISOString().slice(0, 10) === iso).length >= 3, `pickup kosong: ${iso}`);
    }
  }
  for (const v of r.productVariant) {
    const moves = r.stockMovement.filter((m) => m.variantId === v.id);
    assert.equal(moves.reduce((sum, m) => sum + m.delta, 0), v.stock);
    assert(moves.every((m) => m.stockAfter >= 0));
  }
  const load = new Map();
  for (const o of r.order.filter((o) => ["lunas", "selesai", "menunggu_bayar"].includes(o.status))) {
    const key = `${o.pickupDate.toISOString()}|${o.pickupSlot}`;
    load.set(key, (load.get(key) || 0) + 1);
    assert(load.get(key) <= r.pickupSlot.find((s) => s.time === o.pickupSlot).capacity);
  }
  for (const invalid of ["admin@example.test", "one@example.test,two@example.test"]) {
    process.env.SEED_PRACTITIONER_ADMIN_EMAIL = invalid;
    const rejected = memoryClient();
    await assert.rejects(() => runSeed(rejected.client), /Seed ditolak/);
    assert.equal(rejected.deletes, 0);
  }
  console.log(`PASS seed demo ${now.toISOString()}: akun, tanggal, kapasitas, stok, laporan, validasi sebelum reset (memori saja).`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
