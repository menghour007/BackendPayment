import express from 'express';
import session from 'express-session';
import multer from 'multer';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import dotenv from 'dotenv';
import axios from 'axios';
import fs from 'fs';
import { KHQR, CURRENCY, COUNTRY, TAG } from 'ts-khqr';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://ai.fit.num.edu.kh';

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'transactions.json');
const PRODUCTS_FILE = path.join(DATA_DIR, 'products.json');

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const PRODUCT_UPLOAD_DIR = path.join(UPLOAD_DIR, 'products');
const DIST_DIR = path.join(__dirname, 'dist');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PRODUCT_UPLOAD_DIR, { recursive: true });

app.use(
  cors({
    origin: [
      'https://ai.fit.num.edu.kh',
      'http://localhost:5173',
      'http://localhost:3000',
    ],
    credentials: true,
  })
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/uploads', express.static(UPLOAD_DIR));

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'change-this-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    },
  })
);

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, PRODUCT_UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname);
      cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: {
    files: 10,
    fileSize: 5 * 1024 * 1024,
  },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('Only image files are allowed'));
    }
    cb(null, true);
  },
});

const BAKONG_BASE_URL =
  process.env.BAKONG_BASE_URL || 'https://api-bakong.nbc.gov.kh';

const BAKONG_TOKEN = process.env.BAKONG_TOKEN || '';
const BAKONG_ACCOUNT_ID =
  process.env.BAKONG_ACCOUNT_ID ||
  process.env.BAKONG_MERCHANT_ID ||
  'lim_menghour@bkrt';

const BAKONG_MERCHANT_NAME =
  process.env.BAKONG_MERCHANT_NAME || 'MENGHOUR LIM';

const BAKONG_MERCHANT_CITY =
  process.env.BAKONG_MERCHANT_CITY || 'PHNOM PENH';

const PAYMENT_TIMEOUT_SECONDS = Number(
  process.env.PAYMENT_TIMEOUT_SECONDS || 80
);

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

type Product = {
  id: string;
  name: string;
  price: number;
  originalPrice?: number;
  image: string;
  images?: string[];
  description?: string;
  badge?: string;
  category?: string;
  stock?: number;
  active?: boolean;
};

type OrderItem = {
  name: string;
  price: number;
  quantity: number;
};

type Transaction = {
  id: string;
  status: 'PENDING' | 'COMPLETED' | 'EXPIRED';
  amount: string;
  currency: 'USD' | 'KHR';
  description: string;
  createdAt: string;
  md5: string;
  qrString: string;
  deepLink?: string;
  items: OrderItem[];
};

function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;

  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: any) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
}

const db = {
  read(): Transaction[] {
    return readJson<Transaction[]>(DB_FILE, []);
  },
  write(data: Transaction[]) {
    writeJson(DB_FILE, data);
  },
};

const productDb = {
  read(): Product[] {
    const products = readJson<Product[]>(PRODUCTS_FILE, []);

    if (products.length > 0) return products;

    const seedProducts: Product[] = [
      {
        id: crypto.randomUUID(),
        name: 'DJI Air 3',
        price: 0.01,
        image:
          'https://images.unsplash.com/photo-1473968512647-3e447244af8f?auto=format&fit=crop&w=1200&q=80',
        images: [
          'https://images.unsplash.com/photo-1473968512647-3e447244af8f?auto=format&fit=crop&w=1200&q=80',
        ],
        badge: 'NEW',
        category: 'Drone',
        stock: 10,
        active: true,
      },
    ];

    this.write(seedProducts);
    return seedProducts;
  },
  write(data: Product[]) {
    writeJson(PRODUCTS_FILE, data);
  },
};

function requireAuth(req: any, res: any, next: any) {
  if (!req.session?.user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
}

function deleteUploadedFiles(files: Express.Multer.File[] = []) {
  files.forEach((file) => {
    try {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    } catch { }
  });
}

function normalizeItems(items: any): OrderItem[] {
  if (!Array.isArray(items)) return [];

  return items
    .map((item) => ({
      name: String(item?.name || '').trim(),
      price: Number(item?.price),
      quantity: Number(item?.quantity),
    }))
    .filter(
      (item) =>
        item.name &&
        Number.isFinite(item.price) &&
        Number.isFinite(item.quantity) &&
        item.quantity > 0
    );
}

async function generateBakongDeepLink(qrString: string) {
  if (!BAKONG_TOKEN) return undefined;

  const payload = {
    qr: qrString,
    sourceInfo: {
      appIconUrl: process.env.APP_ICON_URL || 'https://bakong.nbc.gov.kh/images/logo.svg',
      appName: process.env.APP_NAME || 'CS Drone Store',
      appDeepLinkCallback:
        process.env.APP_DEEPLINK_CALLBACK ||
        process.env.FRONTEND_URL ||
        'https://ai.fit.num.edu.kh',
    },
  };

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await axios.post(
        `${BAKONG_BASE_URL}/v1/generate_deeplink_by_qr`,
        payload,
        {
          headers: {
            Authorization: `Bearer ${BAKONG_TOKEN}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          timeout: 15000,
          validateStatus: () => true,
        }
      );

      const shortLink = response.data?.data?.shortLink;

      console.log('[Bakong Deeplink]', {
        attempt,
        status: response.status,
        responseCode: response.data?.responseCode,
        message: response.data?.responseMessage,
        shortLink,
      });

      if (
        response.status === 200 &&
        response.data?.responseCode === 0 &&
        typeof shortLink === 'string'
      ) {
        return shortLink;
      }
    } catch (error: any) {
      console.warn('[Bakong Deeplink ERROR]', error?.message || error);
    }

    await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
  }

  return undefined;
}

async function checkBakongPayment(md5: string) {
  if (!BAKONG_TOKEN) return false;

  try {
    const response = await axios.post(
      `${BAKONG_BASE_URL}/v1/check_transaction_by_md5`,
      { md5 },
      {
        headers: {
          Authorization: `Bearer ${BAKONG_TOKEN}`,
          'Content-Type': 'application/json',
        },
        timeout: 8000,
        validateStatus: () => true,
      }
    );

    return response.status === 200 && response.data?.responseCode === 0;
  } catch (error: any) {
    console.warn('[Bakong API ERROR]:', error?.message || error);
    return false;
  }
}

async function sendTelegramMessage(payment: Transaction, customer: any) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;

  const productList =
    payment.items.length > 0
      ? payment.items
        .map(
          (item, index) =>
            `${index + 1}. ${item.name}\nQty: ${item.quantity} x $${item.price}`
        )
        .join('\n\n')
      : 'No items';

  const text = [
    'CS Drone Store - New Order',
    '',
    'Products:',
    productList,
    '',
    `Customer: ${customer?.name || '-'}`,
    `Phone: ${customer?.phone || '-'}`,
    `Address: ${customer?.province || '-'}`,
    '',
    `Total: ${payment.amount} ${payment.currency}`,
    `Payment ID: ${payment.id}`,
    `Order Ref: ${payment.description}`,
  ].join('\n');

  await axios.post(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      chat_id: TELEGRAM_CHAT_ID,
      text,
    }
  );
}

/* TEST */
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    message: 'API working',
    time: new Date().toISOString(),
  });
});

/* AUTH */
app.post('/api/login', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '').trim();

  if (
    username === process.env.ADMIN_USERNAME &&
    password === process.env.ADMIN_PASSWORD
  ) {
    (req.session as any).user = { username };
    return res.json({ success: true, user: { username } });
  }

  return res.status(401).json({ error: 'Invalid username or password' });
});

app.get('/api/me', (req, res) => {
  const user = (req.session as any).user;

  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  return res.json({ user });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ success: true });
  });
});

/* PRODUCTS */
app.get('/api/products', (req, res) => {
  const all = req.query.all === 'true';
  const products = productDb.read();

  if (all) return res.json(products);

  return res.json(products.filter((product) => product.active !== false));
});

app.post(
  '/api/products',
  requireAuth,
  upload.array('images', 10),
  (req, res) => {
    const name = String(req.body?.name || '').trim();
    const price = Number(req.body?.price);
    const files = (req.files as Express.Multer.File[]) || [];
    const images = files.map((file) => `/uploads/products/${file.filename}`);

    if (!name) {
      deleteUploadedFiles(files);
      return res.status(400).json({ error: 'Product name is required' });
    }

    if (!Number.isFinite(price) || price <= 0) {
      deleteUploadedFiles(files);
      return res.status(400).json({ error: 'Valid price is required' });
    }

    if (images.length === 0) {
      return res.status(400).json({ error: 'Please upload at least 1 image' });
    }

    const products = productDb.read();

    const product: Product = {
      id: crypto.randomUUID(),
      name,
      price,
      description: req.body?.description || '',
      originalPrice: req.body?.originalPrice
        ? Number(req.body.originalPrice)
        : undefined,
      image: images[0],
      images,
      badge: req.body?.badge || undefined,
      category: req.body?.category || undefined,
      stock: Number(req.body?.stock || 0),
      active: req.body?.active !== 'false',
    };

    products.push(product);
    productDb.write(products);

    return res.status(201).json(product);
  }
);

app.put(
  '/api/products/:id',
  requireAuth,
  upload.array('images', 10),
  (req, res) => {
    const products = productDb.read();
    const index = products.findIndex((p) => p.id === req.params.id);
    const files = (req.files as Express.Multer.File[]) || [];

    if (index === -1) {
      deleteUploadedFiles(files);
      return res.status(404).json({ error: 'Product not found' });
    }

    const oldProduct = products[index];

    const name = String(req.body?.name || '').trim();
    const price = Number(req.body?.price);

    if (!name || !Number.isFinite(price) || price <= 0) {
      deleteUploadedFiles(files);
      return res.status(400).json({ error: 'Invalid product data' });
    }

    const uploadedImages = files.map(
      (file) => `/uploads/products/${file.filename}`
    );

    const oldImages =
      oldProduct.images && oldProduct.images.length > 0
        ? oldProduct.images
        : [oldProduct.image].filter(Boolean);

    let keepImages = oldImages;

    if (req.body?.keepImages) {
      try {
        const parsed = JSON.parse(String(req.body.keepImages));
        if (Array.isArray(parsed)) keepImages = parsed;
      } catch { }
    }

    const finalImages = [...keepImages, ...uploadedImages].slice(0, 10);

    if (finalImages.length === 0) {
      deleteUploadedFiles(files);
      return res.status(400).json({ error: 'Product needs at least 1 image' });
    }

    products[index] = {
      ...oldProduct,
      name,
      price,
      originalPrice: req.body?.originalPrice
        ? Number(req.body.originalPrice)
        : undefined,
      image: finalImages[0],
      images: finalImages,
      badge: req.body?.badge || undefined,
      category: req.body?.category || undefined,
      stock: Number(req.body?.stock || 0),
      description: req.body?.description || '',
      active: req.body?.active !== 'false',
    };

    productDb.write(products);

    return res.json(products[index]);
  }
);

app.delete('/api/products/:id', requireAuth, (req, res) => {
  const products = productDb.read();
  const nextProducts = products.filter((p) => p.id !== req.params.id);

  if (products.length === nextProducts.length) {
    return res.status(404).json({ error: 'Product not found' });
  }

  productDb.write(nextProducts);

  return res.json({ success: true });
});

/* TRANSACTIONS */
app.get('/api/transactions', (_req, res) => {
  const transactions = db.read().sort((a, b) => {
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  res.json(transactions);
});

/* KHQR */
app.post('/api/generate-khqr', async (req, res) => {
  try {
    const rawAmount = Number(req.body?.amount);
    const currencyType: 'USD' | 'KHR' =
      req.body?.currency === 'KHR' ? 'KHR' : 'USD';

    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      return res.status(400).json({ error: 'Invalid amount' });
    }

    const description =
      typeof req.body?.description === 'string' && req.body.description.trim()
        ? req.body.description.trim()
        : `ORDER-${Date.now()}`;

    const result = KHQR.generate({
      tag: TAG.INDIVIDUAL,
      accountID: BAKONG_ACCOUNT_ID,
      merchantName: BAKONG_MERCHANT_NAME,
      merchantCity: BAKONG_MERCHANT_CITY,
      currency: currencyType === 'KHR' ? CURRENCY.KHR : CURRENCY.USD,
      amount:
        currencyType === 'USD'
          ? Number(rawAmount.toFixed(2))
          : Math.round(rawAmount),
      countryCode: COUNTRY.KH,
      merchantCategoryCode: '5999',
      expirationTimestamp: Date.now() + PAYMENT_TIMEOUT_SECONDS * 1000,
      additionalData: {
        billNumber: description,
        purposeOfTransaction: 'Payment',
      },
    });

    if (!result?.data?.qr || !result?.data?.md5) {
      return res.status(500).json({ error: 'Failed to generate KHQR' });
    }

    const qrString = result.data.qr;
    const md5 = result.data.md5;
    const paymentId = crypto.randomUUID();

    const deepLink = await generateBakongDeepLink(qrString);

    const transactions = db.read();

    transactions.push({
      id: paymentId,
      status: 'PENDING',
      amount:
        currencyType === 'USD'
          ? rawAmount.toFixed(2)
          : Math.round(rawAmount).toString(),
      currency: currencyType,
      description,
      createdAt: new Date().toISOString(),
      md5,
      qrString,
      deepLink,
      items: normalizeItems(req.body?.items),
    });

    db.write(transactions);

    return res.json({ qrString, paymentId, deepLink });
  } catch (error) {
    console.error('[KHQR ERROR]:', error);
    return res.status(500).json({ error: 'Failed to generate KHQR' });
  }
});

app.get('/api/check-status/:paymentId', async (req, res) => {
  const transactions = db.read();
  const payment = transactions.find((t) => t.id === req.params.paymentId);

  if (!payment) return res.status(404).json({ error: 'Payment not found' });

  if (payment.status === 'COMPLETED') {
    return res.json({ status: 'COMPLETED' });
  }

  const elapsed =
    (Date.now() - new Date(payment.createdAt).getTime()) / 1000;

  if (elapsed > PAYMENT_TIMEOUT_SECONDS && payment.status === 'PENDING') {
    payment.status = 'EXPIRED';
    db.write(transactions);
    return res.json({ status: 'EXPIRED' });
  }

  const paid = await checkBakongPayment(payment.md5);

  if (paid) {
    payment.status = 'COMPLETED';
    db.write(transactions);
    return res.json({ status: 'COMPLETED' });
  }

  return res.json({ status: payment.status });
});

app.post('/api/notify-telegram', async (req, res) => {
  try {
    const { paymentId, customer } = req.body;
    const transactions = db.read();
    const payment = transactions.find((t) => t.id === paymentId);

    if (!payment) return res.status(404).json({ error: 'Payment not found' });

    await sendTelegramMessage(payment, customer);

    return res.json({ success: true });
  } catch (error) {
    console.error('[Telegram ERROR]:', error);
    return res.status(500).json({ error: 'Failed to send Telegram' });
  }
});

/* FRONTEND FOR CPANEL/RENDER */
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(DIST_DIR));

  app.get('*', (_req, res) => {
    const indexPath = path.join(DIST_DIR, 'index.html');

    if (!fs.existsSync(indexPath)) {
      return res.status(404).send('Frontend dist/index.html not found');
    }

    res.sendFile(indexPath);
  });
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Bakong account: ${BAKONG_ACCOUNT_ID}`);
});