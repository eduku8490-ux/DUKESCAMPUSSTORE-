require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const admin = require('firebase-admin');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Initialize Firebase Admin from Render Environment Variable
if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}
const db = admin.firestore();

// Pricing Constants (in GHS)
const PRO_PLAN_PRICE = 30;
const BOOST_PRICE = 10;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

// 1. Send Public Keys to Frontend
app.get('/api/config', (req, res) => {
  res.json({
    paystackPublicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
    cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
    cloudinaryUploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET || '',
    firebaseClientConfig: JSON.parse(process.env.FIREBASE_CLIENT_CONFIG || '{}')
  });
});

// 2. Verify Paystack Payment & Activate 30-Day Pro Subscription or 7-Day Boost
app.post('/api/verify-payment', async (req, res) => {
  try {
    const { reference, vendorId, paymentType } = req.body; // paymentType: 'pro_subscription' | 'weekly_boost'
    if (!reference || !vendorId || !paymentType) {
      return res.status(400).json({ error: 'Missing required payment fields' });
    }

    // Verify directly with Paystack API
    const verifyRes = await fetch(`https://paystack.co{encodeURIComponent(reference)}`, {
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
      }
    });
    const verifyData = await verifyRes.json();

    if (!verifyData.status || verifyData.data.status !== 'success') {
      return res.status(400).json({ error: 'Payment verification failed with Paystack' });
    }

    const amountPaidGhs = verifyData.data.amount / 100;
    const now = Date.now();
    const vendorRef = db.collection('vendors').doc(vendorId);
    const vendorSnap = await vendorRef.get();
    const currentData = vendorSnap.exists ? vendorSnap.data() : {};

    if (paymentType === 'pro_subscription') {
      if (amountPaidGhs < PRO_PLAN_PRICE) {
        return res.status(400).json({ error: 'Insufficient amount for Pro Plan' });
      }
      // Extend from current expiry if still active, otherwise from today
      const baseTime = (currentData.subscriptionExpiresAt && currentData.subscriptionExpiresAt > now)
        ? currentData.subscriptionExpiresAt
        : now;
      const newExpiry = baseTime + THIRTY_DAYS_MS;

      await vendorRef.set({
        plan: 'pro',
        subscriptionExpiresAt: newExpiry,
        lastPaymentRef: reference,
        updatedAt: now
      }, { merge: true });

      return res.json({ success: true, plan: 'pro', subscriptionExpiresAt: newExpiry });
    }

    if (paymentType === 'weekly_boost') {
      if (amountPaidGhs < BOOST_PRICE) {
        return res.status(400).json({ error: 'Insufficient amount for Weekly Boost' });
      }
      const baseBoost = (currentData.boostExpiresAt && currentData.boostExpiresAt > now)
        ? currentData.boostExpiresAt
        : now;
      const newBoostExpiry = baseBoost + SEVEN_DAYS_MS;

      await vendorRef.set({
        isFeatured: true,
        boostExpiresAt: newBoostExpiry,
        lastBoostRef: reference,
        updatedAt: now
      }, { merge: true });

      return res.json({ success: true, isFeatured: true, boostExpiresAt: newBoostExpiry });
    }

    return res.status(400).json({ error: 'Invalid paymentType' });
  } catch (err) {
    console.error('Payment verification error:', err);
    res.status(500).json({ error: 'Server error verifying payment' });
  }
});

// 3. Public Storefront Feed (Auto-checks 30-day & 7-day expirations!)
app.get('/api/storefront', async (req, res) => {
  try {
    const now = Date.now();
    const vendorsSnap = await db.collection('vendors').get();
    const productsSnap = await db.collection('products').where('status', '==', 'available').get();

    const vendorsMap = {};
    vendorsSnap.forEach(doc => {
      const v = doc.data();
      const isProActive = v.plan === 'pro' && v.subscriptionExpiresAt > now;
      const isBoostActive = v.boostExpiresAt && v.boostExpiresAt > now;
      vendorsMap[doc.id] = {
        id: doc.id,
        shopName: v.shopName || 'Campus Vendor',
        campus: v.campus || 'All Campuses',
        whatsapp: v.whatsapp || '',
        isVerified: !!v.isVerified,
        isProActive,
        isBoostActive
      };
    });

    // Track how many free products a non-Pro vendor shows (max 2 free items)
    const freeCountPerVendor = {};
    const activeProducts = [];

    productsSnap.forEach(doc => {
      const p = doc.data();
      const vendor = vendorsMap[p.vendorId];
      if (!vendor) return;

      if (!vendor.isProActive) {
        freeCountPerVendor[p.vendorId] = (freeCountPerVendor[p.vendorId] || 0) + 1;
        if (freeCountPerVendor[p.vendorId] > 2) return; // Hide extra items once 30-day Pro expires
      }

      activeProducts.push({
        id: doc.id,
        ...p,
        shopName: vendor.shopName,
        campus: vendor.campus,
        whatsapp: vendor.whatsapp,
        isVerified: vendor.isVerified,
        isFeatured: vendor.isBoostActive
      });
    });

    // Sort boosted/featured shops to the top first
    activeProducts.sort((a, b) => (b.isFeatured === true) - (a.isFeatured === true));

    res.json({ products: activeProducts });
  } catch (err) {
    console.error('Storefront error:', err);
    res.status(500).json({ error: 'Failed to load storefront' });
  }
});

// 4. Super Admin Route: Verify a Vendor or Toggle Status
app.post('/api/admin/verify-vendor', async (req, res) => {
  try {
    const { adminPin, vendorId, isVerified } = req.body;
    if (adminPin !== process.env.ADMIN_SECRET_PIN) {
      return res.status(403).json({ error: 'Invalid Admin PIN' });
    }
    await db.collection('vendors').doc(vendorId).set({ isVerified: !!isVerified }, { merge: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Admin update failed' });
  }
});

// Fallback to index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`DUKESCAMPUSSTORE running on port ${PORT}`));
