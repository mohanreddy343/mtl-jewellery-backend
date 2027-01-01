const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { DatabaseSync } = require("node:sqlite");
const fs = require("fs");
const path = require("path");
const multer = require("multer");

const app = express();
app.use(cors());
app.use(express.json());
app.use("/images", express.static(path.join(process.env.DATA_DIR || __dirname, "images")));
app.use("/images", express.static(path.join(__dirname, "images")));
app.use("/videos", express.static("videos"));

// Change this if your laptop IP changes (run ipconfig to check)
const BASE_URL = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || "http://localhost:3000";
const DATA_DIR = process.env.DATA_DIR || __dirname;

// Use a long random string in real use (set as an environment variable)
const JWT_SECRET = process.env.JWT_SECRET || "change-this-to-a-long-random-string";

// Development: mobile OTP is always 123456. Production (NODE_ENV=production): random OTP.
const DEV_OTP = process.env.NODE_ENV !== "production";

// Sample data, used only to fill the table the first time
const products = [
  { id: "1",  name: "Wireless Bluetooth Earbuds Pro Max",    price: 999,  originalPrice: 1999, image: "earbuds.jpg", category: "Electronics", weight: "50g",   sku: "SKU001", discountPercentage: 50, quantity: 10, posQuantity: 10 },
  { id: "2",  name: "Men's Slim Fit Casual T-Shirt",         price: 349,  originalPrice: 699,  image: "tshirt.jpg",  category: "Fashion",     weight: "200g",  sku: "SKU002", discountPercentage: 50, quantity: 25, posQuantity: 25 },
  { id: "3",  name: "Vitamin C Face Serum 30ml",             price: 449,  originalPrice: 899,  image: "serum.jpg",   category: "Beauty",      weight: "30ml",  sku: "SKU003", discountPercentage: 50, quantity: 15, posQuantity: 15 },
  { id: "4",  name: "Mechanical Gaming Keyboard RGB",        price: 1799, originalPrice: 2999, image: "", category: "Electronics", weight: "850g",  sku: "SKU004", discountPercentage: 40, quantity: 8,  posQuantity: 8 },
  { id: "5",  name: "Women's Running Sneakers Light Foam",   price: 799,  originalPrice: 1499, image: "", category: "Fashion",     weight: "300g",  sku: "SKU005", discountPercentage: 47, quantity: 20, posQuantity: 20 },
  { id: "6",  name: "Stainless Steel Water Bottle 1L",       price: 299,  originalPrice: 599,  image: "", category: "Home",        weight: "400g",  sku: "SKU006", discountPercentage: 50, quantity: 30, posQuantity: 30 },
  { id: "7",  name: "SPF 50 Sunscreen Lotion 100ml",         price: 249,  originalPrice: 449,  image: "", category: "Beauty",      weight: "100ml", sku: "SKU007", discountPercentage: 44, quantity: 10,  posQuantity:10 },
  { id: "8",  name: "Smart LED Desk Lamp USB Charging",      price: 599,  originalPrice: 999,  image: "", category: "Electronics", weight: "600g",  sku: "SKU008", discountPercentage: 40, quantity: 12, posQuantity: 12 },
  { id: "9",  name: "Cotton Bath Towel Set of 2 Soft",       price: 399,  originalPrice: 799,  image: "", category: "Home",        weight: "500g",  sku: "SKU009", discountPercentage: 50, quantity: 18, posQuantity: 18 },
  { id: "10", name: "Smartphone Tempered Glass Screen Guard", price: 99,  originalPrice: 199,  image: "", category: "Mobiles",     weight: "20g",   sku: "SKU010", discountPercentage: 50, quantity: 50, posQuantity: 50 },
];

// ---- Database ----
const db = new DatabaseSync(path.join(DATA_DIR, "mtl.db"));
db.exec("PRAGMA busy_timeout = 5000;");
db.exec("PRAGMA journal_mode = WAL;");

db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    originalPrice REAL,
    image TEXT DEFAULT '',
    category TEXT,
    weight TEXT,
    sku TEXT,
    discountPercentage REAL DEFAULT 0,
    quantity INTEGER DEFAULT 0,
    posQuantity INTEGER DEFAULT 0
  )
`);

// A user signs in with mobile OTP OR email + password, so both are optional but unique
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    mobile TEXT UNIQUE,
    email TEXT UNIQUE,
    passwordHash TEXT,
    createdAt TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

try {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'customer'");
} catch {
  // column already exists (make-admin.js may have added it)
}

db.exec(`
  CREATE TABLE IF NOT EXISTS otps (
    mobile TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    expiresAt INTEGER NOT NULL,
    attempts INTEGER DEFAULT 0,
    createdAt INTEGER NOT NULL
  )
`);

const count = db.prepare("SELECT COUNT(*) AS c FROM products").get().c;
if (count === 0) {
  const insert = db.prepare(`
    INSERT INTO products
    (id, name, price, originalPrice, image, category, weight, sku, discountPercentage, quantity, posQuantity)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const p of products) {
    insert.run(
      p.id, p.name, p.price, p.originalPrice, p.image, p.category,
      p.weight, p.sku, p.discountPercentage, p.quantity, p.posQuantity
    );
  }
  console.log("Products table filled with sample data");
}

// ---- Categories ----
db.exec(`
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    parentId INTEGER REFERENCES categories(id),
    image TEXT DEFAULT ''
  )
`);

// Link products to categories (safe to run every time)
try {
  db.exec("ALTER TABLE products ADD COLUMN categoryId INTEGER");
} catch {
  // column already exists
}

// Sizes of one product (100g / 200g ...) share the same groupId
try {
  db.exec("ALTER TABLE products ADD COLUMN groupId TEXT");
} catch {
  // column already exists
}

const categoryTree = {
  Electronics: ["Audio", "Computer Accessories", "Lighting"],
  Fashion: ["Men", "Women", "Footwear"],
  Beauty: ["Skincare", "Sun Care", "Makeup"],
  Home: ["Kitchen & Bottles", "Bath & Linen", "Decor"],
  Mobiles: ["Phone Accessories", "Chargers & Cables", "Cases & Guards"],
};

// 5 direct products per parent category (existing products count toward the 5)
const directProducts = {
  Electronics: [
    { name: "Portable Bluetooth Speaker",  price: 1299, originalPrice: 2499, weight: "450g", sku: "SKU011" },
    { name: "20000mAh Power Bank",         price: 1199, originalPrice: 1999, weight: "400g", sku: "SKU012" },
    { name: "USB-C Hub 6-in-1",            price: 1499, originalPrice: 2299, weight: "90g",  sku: "SKU013" },
    { name: "Wireless Mouse 2.4G",         price: 499,  originalPrice: 999,  weight: "80g",  sku: "SKU014" },
    { name: "Noise Cancelling Headphones", price: 2499, originalPrice: 4999, weight: "250g", sku: "SKU015" },
  ],
  Fashion: [
    { name: "Women's Cotton Kurti",        price: 599,  originalPrice: 1199, weight: "250g", sku: "SKU016" },
    { name: "Men's Denim Jacket",          price: 1499, originalPrice: 2999, weight: "700g", sku: "SKU017" },
    { name: "Unisex Canvas Backpack",      price: 799,  originalPrice: 1599, weight: "600g", sku: "SKU018" },
    { name: "Men's Leather Wallet",        price: 399,  originalPrice: 799,  weight: "100g", sku: "SKU019" },
    { name: "Polarized Sunglasses",        price: 699,  originalPrice: 1399, weight: "40g",  sku: "SKU020" },
  ],
  Beauty: [
    { name: "Aloe Vera Gel 200ml",         price: 199,  originalPrice: 399,  weight: "200ml", sku: "SKU021" },
    { name: "Matte Lipstick Set of 3",     price: 499,  originalPrice: 999,  weight: "30g",   sku: "SKU022" },
    { name: "Argan Hair Oil 100ml",        price: 349,  originalPrice: 699,  weight: "100ml", sku: "SKU023" },
    { name: "Charcoal Face Wash 100ml",    price: 229,  originalPrice: 449,  weight: "100ml", sku: "SKU024" },
    { name: "Rose Water Toner 120ml",      price: 199,  originalPrice: 349,  weight: "120ml", sku: "SKU025" },
  ],
  Home: [
    { name: "Non-stick Frying Pan 24cm",   price: 699,  originalPrice: 1299, weight: "800g", sku: "SKU026" },
    { name: "Scented Candle Set of 3",     price: 399,  originalPrice: 799,  weight: "450g", sku: "SKU027" },
    { name: "Microfiber Double Bedsheet",  price: 899,  originalPrice: 1799, weight: "900g", sku: "SKU028" },
    { name: "Round Wall Clock",            price: 499,  originalPrice: 999,  weight: "500g", sku: "SKU029" },
    { name: "Storage Basket Set of 3",     price: 449,  originalPrice: 899,  weight: "700g", sku: "SKU030" },
  ],
  Mobiles: [
    { name: "33W Fast Charger",            price: 599,  originalPrice: 1199, weight: "90g",  sku: "SKU031" },
    { name: "USB-C Cable 1m",              price: 199,  originalPrice: 399,  weight: "40g",  sku: "SKU032" },
    { name: "Silicone Phone Case",         price: 249,  originalPrice: 499,  weight: "30g",  sku: "SKU033" },
    { name: "Adjustable Phone Stand",      price: 199,  originalPrice: 399,  weight: "120g", sku: "SKU034" },
    { name: "Wireless Neckband Earphones", price: 799,  originalPrice: 1599, weight: "60g",  sku: "SKU035" },
  ],
};

// Create categories (only if missing)
const insertCategory = db.prepare("INSERT OR IGNORE INTO categories (name, parentId) VALUES (?, ?)");
const findParent = db.prepare("SELECT id FROM categories WHERE name = ? AND parentId IS NULL");

for (const [parentName, subs] of Object.entries(categoryTree)) {
  insertCategory.run(parentName, null);
  const parentId = findParent.get(parentName).id;
  for (const sub of subs) insertCategory.run(sub, parentId);
}

// Link existing products to their parent category by name
db.exec(`
  UPDATE products
  SET categoryId = (
    SELECT c.id FROM categories c WHERE c.name = products.category AND c.parentId IS NULL
  )
  WHERE categoryId IS NULL
`);

// Top up each parent to exactly 5 direct products
const countDirect = db.prepare("SELECT COUNT(*) AS c FROM products WHERE categoryId = ?");
const skuExists = db.prepare("SELECT 1 AS x FROM products WHERE sku = ?");
const maxId = db.prepare("SELECT COALESCE(MAX(CAST(id AS INTEGER)), 0) AS m FROM products");
const insertProduct = db.prepare(`
  INSERT INTO products
  (id, name, price, originalPrice, image, category, weight, sku, discountPercentage, quantity, posQuantity, categoryId)
  VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)
`);

for (const [parentName, items] of Object.entries(directProducts)) {
  const parentId = findParent.get(parentName).id;
  let have = countDirect.get(parentId).c;
  for (const p of items) {
    if (have >= 5) break;
    if (skuExists.get(p.sku)) continue;
    const newId = String(maxId.get().m + 1);
    const discount = Math.round((1 - p.price / p.originalPrice) * 100);
    insertProduct.run(
      newId, p.name, p.price, p.originalPrice, parentName, p.weight, p.sku,
      discount, 20, 20, parentId
    );
    have++;
  }
}

// Placeholder products for subcategories (only when a subcategory has none)
const allSubs = db
  .prepare(
    `SELECT s.id, s.name, p.name AS parentName
     FROM categories s JOIN categories p ON s.parentId = p.id`
  )
  .all();

for (const s of allSubs) {
  if (countDirect.get(s.id).c > 0) continue;
  for (let n = 1; n <= 2; n++) {
    const price = 100 * n + 99;
    insertProduct.run(
      String(maxId.get().m + 1),
      `${s.name} Item ${n}`,
      price,
      price * 2,
      s.parentName,
      "100g",
      `SUB${s.id}-${n}`,
      50,
      20,
      20,
      s.id
    );
  }
}

// ---- Auth helpers ----
function makeToken(user) {
  return jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: "7d" });
}

function publicUser(row) {
  return { id: row.id, name: row.name, mobile: row.mobile || null, email: row.email || null };
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing token" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

const MOBILE_REGEX = /^\+?\d{8,15}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const withImageUrl = (p) => ({
  ...p,
  imageUrl: p.image ? `${BASE_URL}/images/${p.image}` : "",
});

// ---- Routes ----
app.get("/", (req, res) => {
  res.send("MTL Jewellery backend is running");
});

app.get("/products", (req, res) => {
  const { category } = req.query;
  const rows =
    category && category !== "All"
            ? db
          .prepare("SELECT * FROM products WHERE category = ? AND (groupId IS NULL OR groupId = id)")
          .all(category)
      : db.prepare("SELECT * FROM products WHERE groupId IS NULL OR groupId = id").all();

    res.json(rows.map(withImageUrl));
});

// One product with all its sizes
app.get("/products/:id", (req, res) => {
  const p = db.prepare("SELECT * FROM products WHERE id = ?").get(String(req.params.id));
  if (!p) return res.status(404).json({ error: "Product not found" });

  const gid = p.groupId || p.id;
  const variants = db
    .prepare("SELECT * FROM products WHERE id = ? OR groupId = ? ORDER BY price, CAST(id AS INTEGER)")
    .all(gid, gid);

  res.json({
    ...withImageUrl(p),
    variants: variants.length > 1 ? variants.map(withImageUrl) : [],
  });
});

// Similar products: same category, closest price first, without its own sizes
app.get("/products/:id/similar", (req, res) => {
  const p = db
    .prepare("SELECT id, price, categoryId, groupId FROM products WHERE id = ?")
    .get(String(req.params.id));
  if (!p) return res.status(404).json({ error: "Product not found" });
  if (p.categoryId == null) return res.json([]);

  const gid = p.groupId || p.id;
  const rows = db
    .prepare(
      `SELECT * FROM products
       WHERE categoryId = ? AND COALESCE(groupId, id) != ?
         AND (groupId IS NULL OR groupId = id)
       ORDER BY ABS(price - ?) LIMIT 10`
    )
    .all(p.categoryId, gid, p.price);
  res.json(rows.map(withImageUrl));
});

// Splash video: replace Backend/videos/splash.mp4 to change it in the app
app.get("/splash-config", (req, res) => {
  const file = path.join(__dirname, "videos", "splash.mp4");
  if (!fs.existsSync(file)) return res.json({ videoUrl: "", version: "" });
  const st = fs.statSync(file);
  res.json({
    videoUrl: `${BASE_URL}/videos/splash.mp4`,
    version: String(Math.floor(st.mtimeMs)),
  });
});

// All parent categories, each with its subcategories and product counts
app.get("/categories", (req, res) => {
  const parents = db
    .prepare("SELECT id, name, image FROM categories WHERE parentId IS NULL ORDER BY id")
    .all();
  const subs = db.prepare("SELECT id, name, image FROM categories WHERE parentId = ? ORDER BY id");
  const countProducts = db.prepare("SELECT COUNT(*) AS c FROM products WHERE categoryId = ?");

   const catImg = (c) => ({
    ...c,
    imageUrl: c.image ? `${BASE_URL}/images/${c.image}` : "",
  });
  res.json(
    parents.map((p) => ({
      ...catImg(p),
      productCount: countProducts.get(p.id).c,
      subcategories: subs.all(p.id).map((s) => ({
        ...catImg(s),
        productCount: countProducts.get(s.id).c,
      })),
    }))
  );
});

// Products of one category (parent or sub). Add ?includeSub=true for a parent + all its subcategories.
app.get("/categories/:id/products", (req, res) => {
  const id = Number(req.params.id);
  const cat = db.prepare("SELECT * FROM categories WHERE id = ?").get(id);
  if (!cat) return res.status(404).json({ error: "Category not found" });

  const rows =
    req.query.includeSub === "true"
      ? db
          .prepare(
            `SELECT * FROM products
                          WHERE (categoryId = ? OR categoryId IN (SELECT id FROM categories WHERE parentId = ?))
               AND (groupId IS NULL OR groupId = id)`
          )
          .all(id, id)
      : db
          .prepare("SELECT * FROM products WHERE categoryId = ? AND (groupId IS NULL OR groupId = id)")
          .all(id);

  res.json({ category: cat, products: rows.map(withImageUrl) });
});

// ===== MOBILE TAB: OTP login =====

// "Send OTP" button
app.post("/auth/send-otp", (req, res) => {
  if (!DEV_OTP) {
    return res.status(503).json({ error: "Mobile login is not available yet. Please use email." });
  }
  const { mobile } = req.body || {};
  if (!mobile || !MOBILE_REGEX.test(mobile)) {
    return res.status(400).json({ error: "Enter a valid mobile number" });
  }

  // One OTP per 30 seconds per number
  const existing = db.prepare("SELECT createdAt FROM otps WHERE mobile = ?").get(mobile);
  if (existing && Date.now() - existing.createdAt < 30 * 1000) {
    return res.status(429).json({ error: "Please wait 30 seconds before requesting another OTP" });
  }

  const code = DEV_OTP ? "123456" : String(crypto.randomInt(100000, 1000000));
  const now = Date.now();

  db.prepare(
    "INSERT OR REPLACE INTO otps (mobile, code, expiresAt, attempts, createdAt) VALUES (?, ?, ?, 0, ?)"
  ).run(mobile, code, now + 5 * 60 * 1000, now);

  if (DEV_OTP) {
    console.log(`OTP for ${mobile}: ${code}`);
  } else {
    // TODO: send `code` by SMS here using Twilio / MSG91 / Fast2SMS etc.
  }

  res.json({ message: "OTP sent" });
});

// Verify the OTP, then log in (or create the account on first login)
app.post("/auth/verify-otp", (req, res) => {
  const { mobile, code, name } = req.body || {};
  if (!mobile || !code) {
    return res.status(400).json({ error: "mobile and code are required" });
  }

  const otp = db.prepare("SELECT * FROM otps WHERE mobile = ?").get(mobile);
  if (!otp || Date.now() > otp.expiresAt) {
    return res.status(401).json({ error: "OTP expired or not requested" });
  }
  if (otp.attempts >= 5) {
    return res.status(429).json({ error: "Too many attempts. Request a new OTP" });
  }
  if (otp.code !== String(code)) {
    db.prepare("UPDATE otps SET attempts = attempts + 1 WHERE mobile = ?").run(mobile);
    return res.status(401).json({ error: "Incorrect OTP" });
  }

  db.prepare("DELETE FROM otps WHERE mobile = ?").run(mobile);

  let row = db.prepare("SELECT * FROM users WHERE mobile = ?").get(mobile);
  let isNewUser = false;
  if (!row) {
    const userName = name || "User";
    const result = db
      .prepare("INSERT INTO users (name, mobile) VALUES (?, ?)")
      .run(userName, mobile);
    row = { id: Number(result.lastInsertRowid), name: userName, mobile, email: null };
    isNewUser = true;
  }

  res.json({ token: makeToken(row), user: publicUser(row), isNewUser });
});

// ===== EMAIL TAB: Sign Up + Login =====

// "Sign Up" link
app.post("/auth/register", (req, res) => {
  const { name, email, password } = req.body || {};

  if (!name || !email || !password) {
    return res.status(400).json({ error: "name, email and password are required" });
  }
  const cleanEmail = String(email).trim().toLowerCase();
  if (!EMAIL_REGEX.test(cleanEmail)) {
    return res.status(400).json({ error: "Enter a valid email address" });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters" });
  }

  const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(cleanEmail);
  if (existing) {
    return res.status(409).json({ error: "Email already registered. Please log in" });
  }

  const passwordHash = bcrypt.hashSync(String(password), 10);
  const result = db
    .prepare("INSERT INTO users (name, email, passwordHash) VALUES (?, ?, ?)")
    .run(name, cleanEmail, passwordHash);

  if (process.env.ADMIN_EMAIL && cleanEmail === process.env.ADMIN_EMAIL.trim().toLowerCase()) {
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(Number(result.lastInsertRowid));
  }
  const row = { id: Number(result.lastInsertRowid), name, mobile: null, email: cleanEmail };
  res.status(201).json({ token: makeToken(row), user: publicUser(row) });
});

// "Login" button
app.post("/auth/login", (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: "email and password are required" });
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const row = db.prepare("SELECT * FROM users WHERE email = ?").get(cleanEmail);

  // Same message for every failure so attackers can't tell which emails exist
  if (!row || !row.passwordHash || !bcrypt.compareSync(String(password), row.passwordHash)) {
     return res.status(401).json({ error: "Invalid email or password" });
  }

  if (
    process.env.ADMIN_EMAIL &&
    cleanEmail === process.env.ADMIN_EMAIL.trim().toLowerCase() &&
    row.role !== "admin"
  ) {
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(row.id);
  }

  res.json({ token: makeToken(row), user: publicUser(row) });
});

let pwFails = 0, pwLockedUntil = 0;
const sha = (v) => crypto.createHash("sha256").update(String(v)).digest();

app.post("/auth/admin/change-password", (req, res) => {
  if (Date.now() < pwLockedUntil) {
    return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes" });
  }
  const { email, currentPassword, recoveryKey, newPassword } = req.body || {};
  if (String(newPassword || "").length < 8) {
    return res.status(400).json({ error: "New password must be at least 8 characters" });
  }
  const u = db
    .prepare("SELECT id, passwordHash FROM users WHERE email = ? AND role = 'admin'")
    .get(String(email || "").trim().toLowerCase());
  const key = process.env.ADMIN_RECOVERY_KEY || "";
  const ok = u && (recoveryKey
    ? key.length >= 12 && crypto.timingSafeEqual(sha(recoveryKey), sha(key))
    : !!u.passwordHash && bcrypt.compareSync(String(currentPassword || ""), u.passwordHash));
  if (!ok) {
    if (++pwFails >= 5) { pwFails = 0; pwLockedUntil = Date.now() + 15 * 60 * 1000; }
    return res.status(400).json({ error: "Details are incorrect" });
  }
  pwFails = 0;
  db.prepare("UPDATE users SET passwordHash = ? WHERE id = ?")
    .run(bcrypt.hashSync(String(newPassword), 10), u.id);
  res.json({ message: "Password updated" });
});

// Example protected route
app.get("/auth/me", requireAuth, (req, res) => {
  const row = db
        .prepare("SELECT id, name, mobile, email, role, createdAt FROM users WHERE id = ?")
    .get(req.user.id);
  if (!row) return res.status(404).json({ error: "User not found" });
  res.json(row);
});
// ---- Addresses ----
db.exec(`
  CREATE TABLE IF NOT EXISTS addresses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId INTEGER NOT NULL,
    label TEXT NOT NULL DEFAULT 'Home',
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    governorate TEXT NOT NULL,
    area TEXT NOT NULL,
    block TEXT NOT NULL,
    street TEXT NOT NULL,
    building TEXT NOT NULL,
    floor TEXT DEFAULT '',
    flat TEXT DEFAULT '',
    landmark TEXT DEFAULT '',
    createdAt TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

const ADDRESS_LABELS = ["Home", "Work", "Other"];
const GOVERNORATES = [
  "Capital (Al Asimah)", "Hawalli", "Farwaniya", "Ahmadi", "Jahra", "Mubarak Al-Kabeer",
];

// id is returned as a String because the Flutter SavedAddress model expects that
function toAddress(r) {
  return {
    id: String(r.id),
    label: r.label,
    name: r.name,
    phone: r.phone,
    governorate: r.governorate,
    area: r.area,
    block: r.block,
    street: r.street,
    building: r.building,
    floor: r.floor || "",
    flat: r.flat || "",
    landmark: r.landmark || "",
  };
}

// Cleans the body and returns { error } or { data }
function readAddress(body) {
  const b = body || {};
  const s = (v) => String(v ?? "").trim();
  const data = {
    label: ADDRESS_LABELS.includes(s(b.label)) ? s(b.label) : "Home",
    name: s(b.name),
    phone: s(b.phone),
    governorate: s(b.governorate),
    area: s(b.area),
    block: s(b.block),
    street: s(b.street),
    building: s(b.building),
    floor: s(b.floor),
    flat: s(b.flat),
    landmark: s(b.landmark),
  };
  if (!data.name) return { error: "Enter your name" };
 const kuwaitOk = /^[2569]\d{7}$/.test(data.phone);
  const intlOk = /^\+\d{1,4} \d{6,14}$/.test(data.phone);
  if (!kuwaitOk && !intlOk) {
    return { error: "Enter a valid mobile number" };
  }
  if (!GOVERNORATES.includes(data.governorate)) return { error: "Select a governorate" };
  if (!data.area) return { error: "Enter area" };
  if (!data.block) return { error: "Enter block" };
  if (!data.street) return { error: "Enter street" };
  if (!data.building) return { error: "Enter building or house no." };
  return { data };
}

// 1) GET: list my addresses
app.get("/addresses", requireAuth, (req, res) => {
  const rows = db
    .prepare("SELECT * FROM addresses WHERE userId = ? ORDER BY id")
    .all(req.user.id);
  res.json(rows.map(toAddress));
});

// 2) POST: add an address
app.post("/addresses", requireAuth, (req, res) => {
  const { error, data } = readAddress(req.body);
  if (error) return res.status(400).json({ error });

  const r = db
    .prepare(
      `INSERT INTO addresses
       (userId, label, name, phone, governorate, area, block, street, building, floor, flat, landmark)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      req.user.id, data.label, data.name, data.phone, data.governorate, data.area,
      data.block, data.street, data.building, data.floor, data.flat, data.landmark
    );
  const row = db.prepare("SELECT * FROM addresses WHERE id = ?").get(Number(r.lastInsertRowid));
  res.status(201).json(toAddress(row));
});

// 3) PUT: edit an address
app.put("/addresses/:id", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const existing = db
    .prepare("SELECT id FROM addresses WHERE id = ? AND userId = ?")
    .get(id, req.user.id);
  if (!existing) return res.status(404).json({ error: "Address not found" });

  const { error, data } = readAddress(req.body);
  if (error) return res.status(400).json({ error });

  db.prepare(
    `UPDATE addresses SET label = ?, name = ?, phone = ?, governorate = ?, area = ?,
       block = ?, street = ?, building = ?, floor = ?, flat = ?, landmark = ?
     WHERE id = ? AND userId = ?`
  ).run(
    data.label, data.name, data.phone, data.governorate, data.area, data.block,
    data.street, data.building, data.floor, data.flat, data.landmark, id, req.user.id
  );
  res.json(toAddress(db.prepare("SELECT * FROM addresses WHERE id = ?").get(id)));
});

// 4) DELETE: remove an address
app.delete("/addresses/:id", requireAuth, (req, res) => {
  const r = db
    .prepare("DELETE FROM addresses WHERE id = ? AND userId = ?")
    .run(Number(req.params.id), req.user.id);
  if (r.changes === 0) return res.status(404).json({ error: "Address not found" });
  res.json({ message: "Address deleted" });
});

// ---- Orders ----
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId INTEGER,
    customerName TEXT,
    phone TEXT,
    addressJson TEXT NOT NULL,
    paymentMethod TEXT NOT NULL DEFAULT 'Cash on Delivery',
    status TEXT NOT NULL DEFAULT 'Placed',
    total REAL NOT NULL,
    createdAt TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    orderId INTEGER NOT NULL REFERENCES orders(id),
    productId TEXT NOT NULL,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    qty INTEGER NOT NULL
  )
`);

try {
  db.exec("ALTER TABLE orders ADD COLUMN prevStatus TEXT");
} catch {
  // column already exists
}

try {
  db.exec("ALTER TABLE orders ADD COLUMN mapUrl TEXT");
} catch {
  // column already exists
}

// Google Maps link: exact pin if the app sent lat/lng, otherwise a search by address text
function buildMapUrl(a) {
  a = a || {};
  const hasPin = a.lat != null && a.lat !== "" && a.lng != null && a.lng !== "";
  const lat = Number(a.lat);
  const lng = Number(a.lng);
  if (hasPin && Number.isFinite(lat) && Number.isFinite(lng) &&
      Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
  }
  const parts = [
    a.building && `Building ${a.building}`,
    a.street && `Street ${a.street}`,
    a.block && `Block ${a.block}`,
    a.area,
    a.governorate,
    "Kuwait",
  ].filter(Boolean);
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(parts.join(", "))}`;
}

// ---- One-time: make product ids 4 digits (1 -> 1001, 2 -> 1002 ...) ----
// Safe to run on every start: it only touches ids below 1000.
try {
  db.exec("BEGIN");
  db.exec(`UPDATE order_items
           SET productId = CAST(CAST(productId AS INTEGER) + 1000 AS TEXT)
           WHERE CAST(productId AS INTEGER) < 1000`);
  db.exec(`UPDATE products
           SET groupId = CAST(CAST(groupId AS INTEGER) + 1000 AS TEXT)
           WHERE groupId IS NOT NULL AND CAST(groupId AS INTEGER) < 1000`);
  db.exec(`UPDATE products
           SET id = CAST(CAST(id AS INTEGER) + 1000 AS TEXT)
           WHERE CAST(id AS INTEGER) < 1000`);
  db.exec("COMMIT");
} catch (e) {
  try { db.exec("ROLLBACK"); } catch {}
  console.error("Product id migration failed:", e.message);
}

// Reads the token if one is sent, but does not require it (guest orders allowed)
function optionalAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (token) {
    try {
      req.user = jwt.verify(token, JWT_SECRET);
    } catch {
      // ignore a bad token and treat the order as a guest order
    }
  }
  next();
}

// Place an order. Body: { items: [{productId, qty}], address: {...}, paymentMethod }
try { db.exec("ALTER TABLE orders ADD COLUMN deliveryCharge REAL DEFAULT 0"); } catch {}

app.post("/orders", requireAuth, (req, res) => {
  const { items, address } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "Cart is empty" });
  }
  if (!address || typeof address !== "object") {
    return res.status(400).json({ error: "Delivery address is required" });
  }

  const getProduct = db.prepare("SELECT * FROM products WHERE id = ?");
  const lines = [];
  let total = 0;

  for (const it of items) {
    const qty = Number(it.qty);
    const p = getProduct.get(String(it.productId));
    if (!p) return res.status(400).json({ error: `Product ${it.productId} not found` });
    if (!Number.isInteger(qty) || qty < 1) {
      return res.status(400).json({ error: "Invalid quantity" });
    }
    if (qty > Math.max(p.quantity, p.posQuantity)) {
      return res.status(409).json({ error: `Not enough stock for ${p.name}` });
    }
    lines.push({ p, qty });
    total += p.price * qty;
  }

     const delivery = deliveryFee(address, total);
  total = Math.round((total + delivery) * 1000) / 1000;
  const mapUrl = buildMapUrl(address);
  try {
    db.exec("BEGIN");
    const r = db
      .prepare(
                `INSERT INTO orders (userId, customerName, phone, addressJson, paymentMethod, total, mapUrl, deliveryCharge)
         VALUES (?, ?, ?, ?, 'Cash on Delivery', ?, ?, ?)`
      )
      .run(
        req.user ? req.user.id : null,
        String(address.name || ""),
        String(address.phone || ""),
        JSON.stringify(address),
              total,
        mapUrl,
        delivery
      );
    const orderId = Number(r.lastInsertRowid);

    const addItem = db.prepare(
      "INSERT INTO order_items (orderId, productId, name, price, qty) VALUES (?, ?, ?, ?, ?)"
    );
    const reduceStock = db.prepare(
      `UPDATE products
       SET quantity = MAX(quantity - ?, 0), posQuantity = MAX(posQuantity - ?, 0)
       WHERE id = ?`
    );
    for (const { p, qty } of lines) {
      addItem.run(orderId, p.id, p.name, p.price, qty);
      reduceStock.run(qty, qty, p.id);
    }
    db.exec("COMMIT");
        console.log("ORDER:", address.governorate, "/", address.area, "delivery =", delivery);
    res.status(201).json({ orderId, total, deliveryCharge: delivery, status: "Placed", mapUrl });
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    console.error("Order error:", e.message);
    res.status(500).json({ error: "Could not save the order" });
  }
});

// Orders of the logged-in user
app.get("/orders/my", requireAuth, (req, res) => {
  const orders = db
    .prepare("SELECT * FROM orders WHERE userId = ? ORDER BY id DESC")
    .all(req.user.id);
   const itemsOf = db.prepare(
    `SELECT oi.productId, oi.name, oi.price, oi.qty, p.image
     FROM order_items oi LEFT JOIN products p ON p.id = oi.productId
     WHERE oi.orderId = ?`
  );
  res.json(
    orders.map((o) => ({
      ...o,
      address: JSON.parse(o.addressJson),
      items: itemsOf.all(o.id).map((i) => ({
        ...i,
        imageUrl: i.image ? `${BASE_URL}/images/${i.image}` : "",
      })),
    }))
  );
});

// Customer: cancel an order (only while Shipped or Out for delivery)
app.post("/orders/:id/cancel", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const o = db.prepare("SELECT id, status FROM orders WHERE id = ? AND userId = ?").get(id, req.user.id);
  if (!o) return res.status(404).json({ error: "Order not found" });
  if (!["Shipped", "Out for delivery"].includes(o.status)) {
    return res.status(409).json({ error: "This order can no longer be cancelled" });
  }
  db.prepare("UPDATE orders SET status = 'Cancel requested', prevStatus = ? WHERE id = ?").run(
    o.status,
    id
  );
  res.json({ id, status: "Cancel requested" });
});

// Customer: request a return (only after Delivered)
app.post("/orders/:id/return", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const o = db.prepare("SELECT id, status FROM orders WHERE id = ? AND userId = ?").get(id, req.user.id);
  if (!o) return res.status(404).json({ error: "Order not found" });
  if (o.status !== "Delivered") {
    return res.status(409).json({ error: "Only delivered orders can be returned" });
  }
  db.prepare("UPDATE orders SET status = 'Return requested' WHERE id = ?").run(id);
  res.json({ id, status: "Return requested" });
});

// ---- Admin (only users with role = 'admin') ----
// The role is read from the database on every request, so removing admin rights takes effect at once.
function requireAdminUser(req, res, next) {
  requireAuth(req, res, () => {
    const u = db.prepare("SELECT role FROM users WHERE id = ?").get(req.user.id);
    if (!u || u.role !== "admin") return res.status(403).json({ error: "Admin access only" });
    next();
  });
}

const ORDER_STATUSES = ["Placed", "Confirmed", "Shipped", "Out for delivery", "Delivered"];

const notifyOrder = require("./notifications")(app, db, requireAuth, requireAdminUser);

app.get("/admin/orders", requireAdminUser, (req, res) => {
  const orders = db
    .prepare(
      `SELECT o.*, u.name AS userName, u.email AS userEmail, u.mobile AS userMobile
       FROM orders o LEFT JOIN users u ON u.id = o.userId
       ORDER BY o.id DESC`
    )
    .all();
  const itemsOf = db.prepare(
    `SELECT oi.productId, oi.name, oi.price, oi.qty, p.image, p.sku, p.weight
     FROM order_items oi LEFT JOIN products p ON p.id = oi.productId
     WHERE oi.orderId = ?`
  );
  res.json(
    orders.map((o) => {
      const address = JSON.parse(o.addressJson);
      return {
        ...o,
        address,
        mapUrl: o.mapUrl || buildMapUrl(address),
        items: itemsOf.all(o.id).map((i) => ({
          ...i,
          imageUrl: i.image ? `${BASE_URL}/images/${i.image}` : "",
        })),
      };
    })
  );
});

app.patch("/admin/orders/:id/status", requireAdminUser, (req, res) => {
  const status = String((req.body || {}).status || "");
  if (!ORDER_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${ORDER_STATUSES.join(", ")}` });
  }
  const cur = db.prepare("SELECT status FROM orders WHERE id = ?").get(Number(req.params.id));
  if (!cur) return res.status(404).json({ error: "Order not found" });
  if (cur.status === "Cancelled") {
    return res.status(409).json({ error: "This order was cancelled by the customer" });
  }
  if (cur.status === "Cancel requested" || cur.status === "Return requested") {
    return res.status(409).json({ error: "Approve or reject the customer's request first" });
  }
  db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(status, Number(req.params.id));
  if (status !== cur.status) notifyOrder(Number(req.params.id), `Your order is now: ${status}`);
  res.json({ id: Number(req.params.id), status });
});

// ---- Cancel / return requests (admin) ----
const REQUEST_STATUS = { cancel: "Cancel requested", return: "Return requested" };

app.get("/admin/requests", requireAdminUser, (req, res) => {
  const status = REQUEST_STATUS[String(req.query.type || "")];
  if (!status) return res.status(400).json({ error: "type must be cancel or return" });

  const orders = db.prepare("SELECT * FROM orders WHERE status = ? ORDER BY id DESC").all(status);
  const itemsOf = db.prepare(
    `SELECT oi.productId, oi.name, oi.price, oi.qty, p.image, p.sku, p.weight
     FROM order_items oi LEFT JOIN products p ON p.id = oi.productId
     WHERE oi.orderId = ?`
  );
  res.json(
    orders.map((o) => ({
      ...o,
      address: JSON.parse(o.addressJson),
      items: itemsOf.all(o.id).map((i) => ({
        ...i,
        imageUrl: i.image ? `${BASE_URL}/images/${i.image}` : "",
      })),
    }))
  );
});

app.post("/admin/requests/:id/decision", requireAdminUser, (req, res) => {
  const id = Number(req.params.id);
  const approve = (req.body || {}).approve === true;
  const o = db.prepare("SELECT id, status, prevStatus FROM orders WHERE id = ?").get(id);
  if (!o) return res.status(404).json({ error: "Order not found" });

  if (o.status === "Cancel requested") {
    try {
      db.exec("BEGIN");
      let next;
      if (approve) {
        next = "Cancelled";
        const items = db.prepare("SELECT productId, qty FROM order_items WHERE orderId = ?").all(id);
        const restock = db.prepare(
          "UPDATE products SET quantity = quantity + ?, posQuantity = posQuantity + ? WHERE id = ?"
        );
        for (const i of items) restock.run(i.qty, i.qty, i.productId);
      } else {
        next = o.prevStatus || "Shipped";
      }
      db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(next, id);
      db.exec("COMMIT");
      notifyOrder(id, `Your request was ${approve ? "approved" : "rejected"}`);
      return res.json({ id, status: next });
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      return res.status(500).json({ error: "Could not update the request" });
    }
  }

  if (o.status === "Return requested") {
    const next = approve ? "Return approved" : "Delivered";
    db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(next, id);
    notifyOrder(id, `Your request was ${approve ? "approved" : "rejected"}`);
      return res.json({ id, status: next });
  }

  res.status(409).json({ error: "This order has no pending request" });
});

// ================= Admin: categories, products, delivery charges =================
// PASTE THIS BLOCK in server.js, right ABOVE the line:
//   // Simple admin page: open http://localhost:3000/admin on the laptop

// ---- Categories ----
function parentNameOf(categoryId) {
  const c = db.prepare("SELECT id, name, parentId FROM categories WHERE id = ?").get(categoryId);
  if (!c) return null;
  if (!c.parentId) return c.name;
  const p = db.prepare("SELECT name FROM categories WHERE id = ?").get(c.parentId);
  return p ? p.name : null;
}

app.get("/admin/categories", requireAdminUser, (req, res) => {
  const rows = db
    .prepare(
      `SELECT c.id, c.name, c.parentId, c.image, p.name AS parentName,
              (SELECT COUNT(*) FROM products WHERE categoryId = c.id) AS productCount
       FROM categories c LEFT JOIN categories p ON p.id = c.parentId
             ORDER BY COALESCE(c.parentId, c.id), c.parentId IS NOT NULL, c.id`
    )
    .all();
  res.json(
    rows.map((r) => ({
      ...r,
      imageUrl: r.image ? `${BASE_URL}/images/${r.image}` : "",
    }))
  );
});

app.post("/admin/categories", requireAdminUser, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || "").trim();
    const parentId = b.parentId == null ? null : Number(b.parentId);
  const image = String(b.image || "").trim();
  if (/[\\/]/.test(image)) {
    return res.status(400).json({ error: "Image must be a file name inside the images folder" });
  }
  if (!name) return res.status(400).json({ error: "Enter a category name" });
  if (parentId !== null) {
    const p = db.prepare("SELECT id, parentId FROM categories WHERE id = ?").get(parentId);
    if (!p) return res.status(400).json({ error: "Parent category not found" });
    if (p.parentId) {
      return res.status(400).json({ error: "Subcategories can only go under a main category" });
    }
  }
  try {
        const r = db
      .prepare("INSERT INTO categories (name, parentId, image) VALUES (?, ?, ?)")
      .run(name, parentId, image);
    res.status(201).json({ id: Number(r.lastInsertRowid), name, parentId, image });
  } catch {
    res.status(409).json({ error: "A category with this name already exists" });
  }
});

app.put("/admin/categories/:id", requireAdminUser, (req, res) => {
  const id = Number(req.params.id);
    const name = String((req.body || {}).name || "").trim();
  const hasImage = (req.body || {}).image !== undefined;
  const image = String((req.body || {}).image || "").trim();
  if (/[\\/]/.test(image)) {
    return res.status(400).json({ error: "Image must be a file name inside the images folder" });
  }
  if (!name) return res.status(400).json({ error: "Enter a category name" });
  const c = db.prepare("SELECT id, parentId FROM categories WHERE id = ?").get(id);
  if (!c) return res.status(404).json({ error: "Category not found" });
  try {
        db.prepare("UPDATE categories SET name = ? WHERE id = ?").run(name, id);
    if (hasImage) {
      db.prepare("UPDATE categories SET image = ? WHERE id = ?").run(image, id);
    }
    if (!c.parentId) {
      // products keep the main category name in their text column
      db.prepare(
        `UPDATE products SET category = ?
         WHERE categoryId = ? OR categoryId IN (SELECT id FROM categories WHERE parentId = ?)`
      ).run(name, id, id);
    }
    res.json({ id, name });
  } catch {
    res.status(409).json({ error: "A category with this name already exists" });
  }
});

app.delete("/admin/categories/:id", requireAdminUser, (req, res) => {
  const id = Number(req.params.id);
  const c = db.prepare("SELECT id FROM categories WHERE id = ?").get(id);
  if (!c) return res.status(404).json({ error: "Category not found" });
  const subs = db.prepare("SELECT COUNT(*) AS n FROM categories WHERE parentId = ?").get(id).n;
  if (subs > 0) return res.status(409).json({ error: "Delete its subcategories first" });
  const prods = db.prepare("SELECT COUNT(*) AS n FROM products WHERE categoryId = ?").get(id).n;
  if (prods > 0) {
    return res.status(409).json({ error: `Move or delete its ${prods} product(s) first` });
  }
  db.prepare("DELETE FROM categories WHERE id = ?").run(id);
  res.json({ message: "Category deleted" });
});

// ---- Products ----
function readProduct(body) {
  const b = body || {};
  const s = (v) => String(v ?? "").trim();
  const price = Number(b.price);
  const original =
    b.originalPrice === "" || b.originalPrice == null ? price : Number(b.originalPrice);
  const data = {
    name: s(b.name),
    price,
    originalPrice: original,
    categoryId: Number(b.categoryId),
    weight: s(b.weight),
    sku: s(b.sku),
    quantity: Number(b.quantity ?? 0),
    image: s(b.image),
    variantOf: s(b.variantOf),
  };
  if (!data.name) return { error: "Enter the product name" };
  if (!Number.isFinite(data.price) || data.price < 0) return { error: "Enter a valid price" };
  if (!Number.isFinite(data.originalPrice) || data.originalPrice < 0) {
    return { error: "Enter a valid original price" };
  }
  if (!Number.isInteger(data.quantity) || data.quantity < 0) {
    return { error: "Quantity must be a whole number" };
  }
  if (!Number.isInteger(data.categoryId)) return { error: "Select a category" };
  if (/[\\/]/.test(data.image)) {
    return { error: "Image must be a file name inside the images folder" };
  }
  return { data };
}

function saveProduct(req, res, existingId) {
  const { error, data } = readProduct(req.body);
  if (error) return res.status(400).json({ error });

  const catText = parentNameOf(data.categoryId);
  if (!catText) return res.status(400).json({ error: "Category not found" });

  const discount =
    data.originalPrice > data.price
      ? Math.round((1 - data.price / data.originalPrice) * 100)
      : 0;
  const id = existingId || String(maxId.get().m + 1);
  const sku = data.sku || `SKU${String(id).padStart(3, "0")}`;

  const dup = db.prepare("SELECT id FROM products WHERE sku = ? AND id != ?").get(sku, id);
   if (dup) return res.status(409).json({ error: "This SKU is already used by another product" });

  // Size option of another product: share its groupId
  let groupId = null;
  if (data.variantOf) {
    const main = db.prepare("SELECT id, groupId FROM products WHERE id = ?").get(data.variantOf);
    if (!main) return res.status(400).json({ error: "Main product ID not found" });
    if (main.id === id) {
      return res.status(400).json({ error: "A product cannot be a size of itself" });
    }
    groupId = main.groupId || main.id;
    if (!main.groupId) {
      db.prepare("UPDATE products SET groupId = ? WHERE id = ?").run(main.id, main.id);
    }
  }

  if (existingId) {
    const r = db
      .prepare(
        `UPDATE products SET name = ?, price = ?, originalPrice = ?, image = ?, category = ?,
                 weight = ?, sku = ?, discountPercentage = ?, quantity = ?, posQuantity = ?, categoryId = ?,
           groupId = COALESCE(?, groupId)
         WHERE id = ?`
      )
      .run(
        data.name, data.price, data.originalPrice, data.image, catText, data.weight, sku,
        discount, data.quantity, data.quantity, data.categoryId, groupId, existingId
      );
    if (r.changes === 0) return res.status(404).json({ error: "Product not found" });
  } else {
       db.prepare(
      `INSERT INTO products
       (id, name, price, originalPrice, image, category, weight, sku, discountPercentage, quantity, posQuantity, categoryId, groupId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, data.name, data.price, data.originalPrice, data.image, catText, data.weight, sku,
      discount, data.quantity, data.quantity, data.categoryId, groupId
    );
  }
  const row = db.prepare("SELECT * FROM products WHERE id = ?").get(id);
  res.status(existingId ? 200 : 201).json(withImageUrl(row));
}

app.get("/admin/products", requireAdminUser, (req, res) => {
  const rows = db
    .prepare(
      `SELECT p.*, c.name AS categoryName
       FROM products p LEFT JOIN categories c ON c.id = p.categoryId
       ORDER BY CAST(p.id AS INTEGER) DESC`
    )
    .all();
  res.json(rows.map(withImageUrl));
});

// ---- Image upload (admin) ----
const IMAGES_DIR = path.join(DATA_DIR, "images");
fs.mkdirSync(IMAGES_DIR, { recursive: true });

const IMAGE_EXTS = [".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".heif", ".bmp"];

const upload = multer({
  storage: multer.diskStorage({
    destination: IMAGES_DIR,
    filename: (req, file, cb) => {
      let ext = path.extname(file.originalname).toLowerCase();
      if (!IMAGE_EXTS.includes(ext)) ext = ".jpg";
      cb(null, Date.now() + "-" + Math.round(Math.random() * 1e6) + ext);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    cb(null, file.mimetype.startsWith("image/") || file.mimetype === "application/octet-stream"),
});

app.post("/admin/upload", requireAdminUser, upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Please choose an image file" });
  res.json({ filename: req.file.filename });
});

app.post("/admin/products", requireAdminUser, (req, res) => saveProduct(req, res, null));

app.put("/admin/products/:id", requireAdminUser, (req, res) =>
  saveProduct(req, res, String(req.params.id))
);

app.delete("/admin/products/:id", requireAdminUser, (req, res) => {
  const r = db.prepare("DELETE FROM products WHERE id = ?").run(String(req.params.id));
  if (r.changes === 0) return res.status(404).json({ error: "Product not found" });
  res.json({ message: "Product deleted" });
});

// ---- Banners (home screen) ----
// ---- Suggested products (from customers) ----
db.exec(`
  CREATE TABLE IF NOT EXISTS suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId INTEGER,
    name TEXT NOT NULL,
    image TEXT DEFAULT '',
    createdAt TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

// Customer: send a suggestion (multipart: name + optional image)
app.post("/suggestions", requireAuth, upload.single("image"), (req, res) => {
  const name = String((req.body || {}).name || "").trim();
  if (!name) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch {} }
    return res.status(400).json({ error: "Enter the product name" });
  }
  if (name.length > 120) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch {} }
    return res.status(400).json({ error: "Product name is too long" });
  }
  const image = req.file ? req.file.filename : "";
  const r = db
    .prepare("INSERT INTO suggestions (userId, name, image) VALUES (?, ?, ?)")
    .run(req.user.id, name, image);
  res.status(201).json({ id: Number(r.lastInsertRowid), name, image });
});

// Admin: all suggestions, newest first
app.get("/admin/suggestions", requireAdminUser, (req, res) => {
  const rows = db
    .prepare(
      `SELECT s.id, s.name, s.image, s.createdAt,
              u.name AS userName, u.mobile AS userMobile, u.email AS userEmail
       FROM suggestions s LEFT JOIN users u ON u.id = s.userId
       ORDER BY s.id DESC`
    )
    .all();
  res.json(
    rows.map((r) => ({
      ...r,
      imageUrl: r.image ? `${BASE_URL}/images/${r.image}` : "",
    }))
  );
});

// Admin: delete a suggestion
app.delete("/admin/suggestions/:id", requireAdminUser, (req, res) => {
  const r = db.prepare("DELETE FROM suggestions WHERE id = ?").run(Number(req.params.id));
  if (r.changes === 0) return res.status(404).json({ error: "Suggestion not found" });
  res.json({ message: "Suggestion deleted" });
});

// ---- Banners (home screen) ----
db.exec(`
  CREATE TABLE IF NOT EXISTS banners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    image TEXT NOT NULL,
    link TEXT DEFAULT '',
    createdAt TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

const bannerOut = (b) => ({
  id: b.id,
  image: b.image,
  link: b.link || "",
  imageUrl: b.image ? `${BASE_URL}/images/${b.image}` : "",
});

function readBanner(body, requireImage) {
  const b = body || {};
  const image = String(b.image ?? "").trim();
  const link = String(b.link ?? "").trim();
  if (/[\\/]/.test(image)) {
    return { error: "Image must be a file name inside the images folder" };
  }
  if (requireImage && !image) return { error: "Choose a banner image" };
  if (link && !/^https?:\/\/\S+$/i.test(link)) {
    return { error: "Link must start with http:// or https://" };
  }
  return { data: { image, link } };
}

// Public: the home screen reads this
app.get("/banners", (req, res) => {
  res.json(db.prepare("SELECT * FROM banners ORDER BY id").all().map(bannerOut));
});

app.get("/admin/banners", requireAdminUser, (req, res) => {
  res.json(db.prepare("SELECT * FROM banners ORDER BY id").all().map(bannerOut));
});

app.post("/admin/banners", requireAdminUser, (req, res) => {
  const { error, data } = readBanner(req.body, true);
  if (error) return res.status(400).json({ error });
  const r = db.prepare("INSERT INTO banners (image, link) VALUES (?, ?)").run(data.image, data.link);
  const row = db.prepare("SELECT * FROM banners WHERE id = ?").get(Number(r.lastInsertRowid));
  res.status(201).json(bannerOut(row));
});

app.put("/admin/banners/:id", requireAdminUser, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare("SELECT id FROM banners WHERE id = ?").get(id);
  if (!existing) return res.status(404).json({ error: "Banner not found" });
  const { error, data } = readBanner(req.body, false);
  if (error) return res.status(400).json({ error });
  if (data.image) {
    db.prepare("UPDATE banners SET image = ? WHERE id = ?").run(data.image, id);
  }
  db.prepare("UPDATE banners SET link = ? WHERE id = ?").run(data.link, id);
  res.json(bannerOut(db.prepare("SELECT * FROM banners WHERE id = ?").get(id)));
});

app.delete("/admin/banners/:id", requireAdminUser, (req, res) => {
  const r = db.prepare("DELETE FROM banners WHERE id = ?").run(Number(req.params.id));
  if (r.changes === 0) return res.status(404).json({ error: "Banner not found" });
  res.json({ message: "Banner deleted" });
});

// ---- Delivery charges (per governorate + optional free-delivery limit) ----
db.exec(`
  CREATE TABLE IF NOT EXISTS delivery_charges (
    governorate TEXT PRIMARY KEY,
    charge REAL NOT NULL DEFAULT 0
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )
`);
for (const g of GOVERNORATES) {
  db.prepare("INSERT OR IGNORE INTO delivery_charges (governorate, charge) VALUES (?, 0)").run(g);
}

const AREAS = {
  "Capital (Al Asimah)": ["Kuwait City","Sharq","Dasman","Mirqab","Salhiya","Qibla","Abdullah Al-Salem","Daiya","Shamiya","Rawda","Adailiya","Khaldiya","Kaifan","Faiha","Qadsiya","Mansouriya","Nuzha","Shuwaikh","Sulaibikhat","Doha","Yarmouk","Qortuba","Surra"],
  "Hawalli": ["Hawalli","Salmiya","Jabriya","Rumaithiya","Salwa","Bayan","Mishref","Shaab","Bidaa","Maidan Hawalli","Siddiq","Zahra","Hateen","Salam","Shuhada"],
  "Farwaniya": ["Farwaniya","Khaitan","Jleeb Al-Shuyoukh","Abraq Khaitan","Andalus","Ardiya","Rabiya","Omariya","Rigai","Sabah Al-Nasser","Ishbiliya","Dajeej","Firdous"],
  "Ahmadi": ["Ahmadi","Fahaheel","Mangaf","Abu Halifa","Fintas","Mahboula","Riqqa","Sabahiya","Hadiya","Egaila","Wafra","Fahad Al-Ahmad","Ali Sabah Al-Salem","Sabah Al-Ahmad","Jaber Al-Ali","Dhaher"],
  "Jahra": ["Jahra","Naseem","Qasr","Saad Al-Abdullah","Sulaibiya","Oyoun","Waha","Taima","Nahda","Amghara"],
  "Mubarak Al-Kabeer": ["Mubarak Al-Kabeer","Qurain","Qusour","Adan","Sabah Al-Salem","Messila","Funaitees","Abu Fatira","Abu Al Hasaniya"],
};
db.exec(`CREATE TABLE IF NOT EXISTS delivery_area_charges (
  governorate TEXT NOT NULL, area TEXT NOT NULL, charge REAL NOT NULL,
  PRIMARY KEY (governorate, area))`);

function deliveryConfig() {
  const base = db.prepare("SELECT charge FROM delivery_charges WHERE governorate = ?");
  const own = db.prepare("SELECT charge FROM delivery_area_charges WHERE governorate = ? AND area = ?");
  const f = db.prepare("SELECT value FROM settings WHERE key = 'freeDeliveryAbove'").get();
  return {
    charges: GOVERNORATES.map((g) => ({
      governorate: g,
      charge: base.get(g)?.charge ?? 0,
      areas: AREAS[g].map((a) => ({ area: a, charge: own.get(g, a)?.charge ?? null })),
    })),
    freeAbove: f ? Number(f.value) : 0,
  };
}

function deliveryFee(address, subtotal) {
  const cfg = deliveryConfig();
  if (cfg.freeAbove > 0 && subtotal >= cfg.freeAbove) return 0;
  const g = cfg.charges.find((c) => c.governorate === address.governorate);
  if (!g) return 0;
  return g.areas.find((a) => a.area === address.area)?.charge ?? g.charge;
}

// Public: the app can read this at checkout
app.get("/delivery-charges", (req, res) => res.json(deliveryConfig()));

app.get("/admin/delivery", requireAdminUser, (req, res) => res.json(deliveryConfig()));

app.put("/admin/delivery", requireAdminUser, (req, res) => {
  const b = req.body || {};
  const list = Array.isArray(b.charges) ? b.charges : [];
  const freeAbove = Number(b.freeAbove ?? 0);
  if (!Number.isFinite(freeAbove) || freeAbove < 0) {
    return res.status(400).json({ error: "Enter a valid free-delivery amount" });
  }
   const ok = (v) => Number.isFinite(Number(v)) && Number(v) >= 0;
  for (const c of list) {
    if (!GOVERNORATES.includes(c.governorate) || !ok(c.charge) ||
        (c.areas || []).some((a) => !AREAS[c.governorate].includes(a.area) ||
          (a.charge != null && !ok(a.charge)))) {
      return res.status(400).json({ error: `Invalid charge for ${c.governorate}` });
    }
  }
  const up = db.prepare("UPDATE delivery_charges SET charge = ? WHERE governorate = ?");
  const del = db.prepare("DELETE FROM delivery_area_charges WHERE governorate = ? AND area = ?");
  const put = db.prepare("INSERT OR REPLACE INTO delivery_area_charges VALUES (?, ?, ?)");
  for (const c of list) {
    up.run(Number(c.charge), c.governorate);
    for (const a of c.areas || []) {
      if (a.charge == null) del.run(c.governorate, a.area);
            else put.run(c.governorate, a.area, Number(a.charge));
    }
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('freeDeliveryAbove', ?)").run(
    String(freeAbove)
  );
  res.json(deliveryConfig());
});
// Simple admin page: open http://localhost:3000/admin on the laptop
app.get("/admin", (req, res) => {
  res.type("html").send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Orders admin</title>
<style>
  body{font-family:Arial,sans-serif;margin:16px;max-width:900px}
  .card{border:1px solid #ccc;border-radius:10px;padding:12px;margin:12px 0}
  button{margin:4px 4px 0 0;padding:8px 12px;border:1px solid #FFA000;background:#fff;border-radius:16px;cursor:pointer}
  button.on{background:#FFA000;color:#fff}
  .muted{color:#666;font-size:13px}
</style></head><body>
<h2>Orders admin</h2>
<input id="email" placeholder="Admin email" style="padding:8px;width:200px">
<input id="pw" type="password" placeholder="Password" style="padding:8px;width:160px">
<button id="load">Load orders</button>
<div id="msg" class="muted"></div>
<div id="list"></div>
<script>
const STEPS = ${JSON.stringify(ORDER_STATUSES)};
const $ = (id) => document.getElementById(id);
let token = "";
const hdr = () => ({ "Content-Type": "application/json", "Authorization": "Bearer " + token });

async function load() {
  $("msg").textContent = "Loading...";
  const lr = await fetch("/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: $("email").value, password: $("pw").value }) });
  const ld = await lr.json();
  if (!lr.ok) { $("msg").textContent = ld.error || "Login failed"; return; }
  token = ld.token;
  const r = await fetch("/admin/orders", { headers: hdr() });
  const data = await r.json();
  if (!r.ok) { $("msg").textContent = data.error || "Error"; $("list").replaceChildren(); return; }
  $("msg").textContent = data.length + " order(s)";
  $("list").replaceChildren(...data.map(card));
}

function card(o) {
  const d = document.createElement("div"); d.className = "card";
  const h = document.createElement("b");
  h.textContent = "Order #" + o.id + " - KWD " + o.total + " - " + o.createdAt + " UTC";
  const who = document.createElement("div"); who.className = "muted";
  const a = o.address || {};
  who.textContent = (o.customerName || "") + " " + (o.phone || "") + " | " +
    [a.area, a.block && "Block " + a.block, a.street, a.building].filter(Boolean).join(", ");
  const items = document.createElement("div");
  items.textContent = o.items.map((i) => i.name + " x" + i.qty).join(", ");
  const st = document.createElement("div");
  STEPS.forEach((s) => {
    const b = document.createElement("button");
    b.textContent = s; if (s === o.status) b.className = "on";
    b.onclick = () => setStatus(o.id, s);
    st.appendChild(b);
  });
  d.append(h, who, items, st);
  return d;
}

async function setStatus(id, status) {
  const r = await fetch("/admin/orders/" + id + "/status", {
    method: "PATCH", headers: hdr(), body: JSON.stringify({ status }),
  });
  const data = await r.json();
  if (!r.ok) { $("msg").textContent = data.error || "Error"; return; }
  load();
}
$("load").onclick = load;
</script></body></html>`);
});

if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  const adminEmail = process.env.ADMIN_EMAIL.trim().toLowerCase();
  const hash = bcrypt.hashSync(String(process.env.ADMIN_PASSWORD), 10);
  const u = db.prepare("SELECT id FROM users WHERE email = ?").get(adminEmail);
  if (u) {
       db.prepare("UPDATE users SET passwordHash = COALESCE(passwordHash, ?), role = 'admin' WHERE id = ?").run(hash, u.id);
  } else {
    db.prepare("INSERT INTO users (name, email, passwordHash, role) VALUES ('Admin', ?, ?, 'admin')")
      .run(adminEmail, hash);
  }
  console.log("Admin account ready:", adminEmail);
}
const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

server.on("error", (err) => {
  console.error("Server error:", err.message);
  process.exit(1);
});