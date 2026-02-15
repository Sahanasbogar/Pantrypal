const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
require('dotenv').config();

const User = require('./models/User');
const Inventory = require('./models/Inventory');
const Purchase = require('./models/Purchase');
const { load: loadStorage, save: saveStorage } = require('./storage');

const app = express();

app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'pantry_secret_2026';
const MONGO_URI = process.env.MONGO_URI || process.env.DATABASE_URL || 'mongodb://127.0.0.1:27017/pantrypal';

let useMongoDB = true;
let USERS_DB = [];
let INVENTORY_DB = [];
let PURCHASES_DB = [];

// --- MongoDB Connection & Server Start ---
const startServer = async () => {
    try {
        await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
        console.log('✅ MongoDB Connected: pantrypal');
    } catch (err) {
        useMongoDB = false;
        const data = loadStorage();
        USERS_DB = data.users || [];
        INVENTORY_DB = data.inventory || [];
        PURCHASES_DB = data.purchases || [];
        console.log('📁 Using local file storage (data persists!)');
    }

    app.listen(PORT, () => {
        console.log(`🚀 Server running on port ${PORT} — ready for PantryPal+`);
    });
};
startServer();

const calculateDiscount = (item) => {
    const today = new Date();
    const expiry = new Date(item.expiryDate);
    const monthsLeft = (expiry - today) / (1000 * 60 * 60 * 24 * 30.44);
    const qty = item.quantity || 0;

    let qtyDisc = 0;
    if (qty > 300) qtyDisc = 20;
    else if (qty > 150) qtyDisc = 12;
    else if (qty > 100) qtyDisc = 8;
    else if (qty > 50) qtyDisc = 5;

    let expDisc = 0;
    let status = "Fresh";
    let color = "emerald";

    if (monthsLeft <= 0) { status = "EXPIRED"; color = "slate"; expDisc = 0; }
    else if (monthsLeft < 3) { expDisc = 40; status = "URGENT SALE"; color = "rose"; }
    else if (monthsLeft < 6) { expDisc = 20; status = "USE SOON"; color = "orange"; }
    else if (monthsLeft < 12) { expDisc = 10; status = "Watch List"; color = "amber"; }
    else { expDisc = 2; }

    let catBonus = 0;
    if (['Dairy', 'Bakery'].includes(item.category)) catBonus = 10;
    else if (item.category === 'Medicines') catBonus = 15;
    else if (item.category === 'Snacks') catBonus = 5;

    let baseDisc = (monthsLeft < 3) ? expDisc : Math.max(qtyDisc, expDisc);
    let finalDisc = baseDisc + catBonus;

    if (finalDisc > 50) finalDisc = 50;
    if (monthsLeft <= 0) finalDisc = 0;

    return { 
        finalDiscount: Math.round(finalDisc), 
        statusLabel: status,
        themeColor: color,
        daysLeft: Math.ceil(monthsLeft * 30.44),
        isOverstocked: qty > 150
    };
};

// --- Auth Middleware ---
function auth(req, res, next) {
    const token = req.header('Authorization')?.split(' ')[1];
    if (!token) return res.status(401).json({ message: "Denied" });
    try { 
        req.user = jwt.verify(token, JWT_SECRET); 
        next(); 
    } catch (e) { 
        return res.status(400).json({ message: "Invalid Token" }); 
    }
}

// --- Auth Routes ---
app.post('/api/auth/register', async (req, res) => {
    try {
        const { name, phone, password, role } = req.body;
        if (!name || !phone || !password || !role) {
            return res.status(400).json({ message: "All fields required" });
        }
        console.log(`📝 Registering: ${name} (${phone})`);
        
        if (useMongoDB) {
            const existing = await User.findOne({ phone });
            if (existing) return res.status(400).json({ message: "User already exists" });
            const hashedPassword = await bcrypt.hash(password, 10);
            await User.create({ name, phone, password: hashedPassword, role });
        } else {
            if (USERS_DB.find(u => u.phone === phone)) return res.status(400).json({ message: "User already exists" });
            const hashedPassword = await bcrypt.hash(password, 10);
            USERS_DB.push({ id: Date.now().toString(), name, phone, password: hashedPassword, role });
            saveStorage(USERS_DB, INVENTORY_DB, PURCHASES_DB);
        }
        console.log("✅ User Created");
        res.status(201).json({ message: "User Created" });
    } catch (err) { 
        console.error(err);
        res.status(500).json({ message: "Server Error" }); 
    }
});

app.post('/api/auth/login', async (req, res) => {
    try {
        const { phone, password } = req.body;
        const user = useMongoDB 
            ? await User.findOne({ phone })
            : USERS_DB.find(u => u.phone === phone);
        if (!user) return res.status(400).json({ message: "User not found" });
        
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(400).json({ message: "Invalid Password" });
        
        const id = useMongoDB ? user._id.toString() : user.id;
        const token = jwt.sign({ id, role: user.role }, JWT_SECRET);
        console.log(`🔑 Logged in: ${user.name}`);
        res.json({ token, user: { name: user.name, phone: user.phone, role: user.role } });
    } catch (e) { 
        console.error(e);
        res.status(500).json({ message: "Server Error" }); 
    }
});

// --- Inventory Routes ---
app.get('/api/inventory', auth, async (req, res) => {
    try {
        const items = useMongoDB 
            ? await Inventory.find({ ownerId: req.user.id }).lean()
            : INVENTORY_DB.filter(i => i.ownerId === req.user.id);
        const enriched = items.map(item => {
            const id = item._id ? item._id.toString() : item._id;
            const rules = calculateDiscount(item);
            return { ...item, _id: id || item._id, ...rules };
        });
        res.json(enriched);
    } catch (e) { 
        console.error(e);
        res.status(500).json({ message: "Error" }); 
    }
});

app.post('/api/inventory', auth, async (req, res) => {
    try {
        const { name, barcode, expiryDate, quantity, quantityUnit, price, category } = req.body;
        const itemData = {
            name: name || 'Unknown',
            barcode: barcode || '',
            expiryDate: expiryDate || new Date(),
            quantity: Number(quantity) || 0,
            quantityUnit: quantityUnit || '',
            price: Number(price) || 0,
            category: category || 'General',
            ownerId: req.user.id
        };
        let newItem;
        if (useMongoDB) {
            newItem = await Inventory.create(itemData);
            const itemObj = newItem.toObject();
            const rules = calculateDiscount(itemObj);
            console.log(`📦 Added item: ${newItem.name}`);
            return res.status(201).json({ ...itemObj, _id: itemObj._id.toString(), ...rules });
        }
        newItem = { ...itemData, _id: Date.now().toString(), createdAt: new Date() };
        INVENTORY_DB.push(newItem);
        saveStorage(USERS_DB, INVENTORY_DB, PURCHASES_DB);
        const rules = calculateDiscount(newItem);
        console.log(`📦 Added item: ${newItem.name}`);
        res.status(201).json({ ...newItem, ...rules });
    } catch (e) { 
        console.error(e);
        res.status(500).json({ message: "Error" }); 
    }
});

// --- Barcode Lookup (for scanner) ---
app.get('/api/inventory/by-barcode/:barcode', auth, async (req, res) => {
    try {
        const { barcode } = req.params;
        if (useMongoDB) {
            const item = await Inventory.findOne({ ownerId: req.user.id, barcode }).lean();
            if (!item) return res.status(404).json({ message: "Product not found" });
            const rules = calculateDiscount(item);
            res.json({ ...item, _id: item._id.toString(), ...rules });
        } else {
            const item = INVENTORY_DB.find(i => i.ownerId === req.user.id && String(i.barcode) === String(barcode));
            if (!item) return res.status(404).json({ message: "Product not found" });
            const rules = calculateDiscount(item);
            res.json({ ...item, ...rules });
        }
    } catch (e) { res.status(500).json({ message: "Error" }); }
});

// --- Sales / Purchases ---
function genPasscode() {
    return String(Math.floor(100000 + Math.random() * 900000));
}

app.post('/api/sales', auth, async (req, res) => {
    try {
        const { items } = req.body;
        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ message: "Items required" });
        }
        const totalAmount = items.reduce((s, i) => s + (i.total || 0), 0);
        let passcode = genPasscode();
        while (true) {
            const exists = useMongoDB ? await Purchase.findOne({ passcode }) : PURCHASES_DB.find(p => p.passcode === passcode);
            if (!exists) break;
            passcode = genPasscode();
        }
        const purchaseData = { passcode, items, totalAmount, retailerId: req.user.id };
        if (useMongoDB) {
            const p = await Purchase.create(purchaseData);
            res.status(201).json({ ...purchaseData, _id: p._id.toString(), createdAt: p.createdAt });
        } else {
            const p = { ...purchaseData, _id: Date.now().toString(), createdAt: new Date() };
            PURCHASES_DB.push(p);
            saveStorage(USERS_DB, INVENTORY_DB, PURCHASES_DB);
            res.status(201).json(p);
        }
        console.log(`🧾 Sale completed. Passcode: ${passcode}`);
    } catch (e) { console.error(e); res.status(500).json({ message: "Error" }); }
});

app.get('/api/sales', auth, async (req, res) => {
    try {
        const list = useMongoDB
            ? await Purchase.find({ retailerId: req.user.id }).sort({ createdAt: -1 }).lean()
            : PURCHASES_DB.filter(p => p.retailerId === req.user.id).sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
        res.json(list.map(p => ({ ...p, _id: p._id?.toString?.() || p._id })));
    } catch (e) { res.status(500).json({ message: "Error" }); }
});

app.get('/api/sales/:id', auth, async (req, res) => {
    try {
        const id = req.params.id;
        const p = useMongoDB
            ? await Purchase.findOne({ _id: id, retailerId: req.user.id }).lean()
            : PURCHASES_DB.find(x => (x._id === id || x._id?.toString?.() === id) && x.retailerId === req.user.id);
        if (!p) return res.status(404).json({ message: "Not found" });
        res.json({ ...p, _id: p._id?.toString?.() || p._id });
    } catch (e) { res.status(500).json({ message: "Error" }); }
});

// --- Customer: Claim purchase by passcode ---
app.post('/api/purchases/claim', auth, async (req, res) => {
    try {
        const { passcode } = req.body;
        if (!passcode || String(passcode).length !== 6) {
            return res.status(400).json({ message: "Valid 6-digit passcode required" });
        }
        const p = useMongoDB
            ? await Purchase.findOne({ passcode: String(passcode) })
            : PURCHASES_DB.find(x => String(x.passcode) === String(passcode));
        if (!p) return res.status(404).json({ message: "Invalid passcode" });
        if (p.claimedBy) return res.status(400).json({ message: "Passcode already used" });
        const customerId = req.user.id;
        for (const it of p.items) {
            const invData = {
                name: it.name,
                barcode: it.barcode || '',
                expiryDate: it.expiryDate || new Date(Date.now() + 30*24*60*60*1000),
                quantity: it.units,
                quantityUnit: it.quantityUnit || '',
                price: it.price,
                category: it.category || 'General',
                ownerId: customerId
            };
            if (useMongoDB) await Inventory.create(invData);
            else { INVENTORY_DB.push({ ...invData, _id: Date.now() + Math.random(), createdAt: new Date() }); }
        }
        if (useMongoDB) { p.claimedBy = customerId; await p.save(); }
        else { p.claimedBy = customerId; saveStorage(USERS_DB, INVENTORY_DB, PURCHASES_DB); }
        res.json({ message: "Purchase claimed!", items: p.items });
    } catch (e) { console.error(e); res.status(500).json({ message: "Error" }); }
});

// --- Health Check ---
app.get('/api/health', (req, res) => {
    res.json({ ok: true, db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected' });
});

