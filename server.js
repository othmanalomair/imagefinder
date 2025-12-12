const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const archiver = require('archiver');
const sharp = require('sharp');

const app = express();
const PORT = 3030;

// إعدادات تحسين الصور
const MAX_IMAGE_WIDTH = 1200;
const MAX_IMAGE_HEIGHT = 1200;
const JPEG_QUALITY = 85;

// مجلد الجلسات
const SESSIONS_DIR = path.join(__dirname, 'sessions');
if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR);
}

// مجلد الإخراج
const OUTPUT_DIR = path.join(__dirname, 'output');
if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR);
}

// الجلسة الحالية
let currentSession = null;
let currentItems = [];
let currentCategory = '';

app.use(express.json({ limit: '50mb' }));
app.use(express.static('public'));

// خدمة الصور من مجلد الجلسة الحالية
app.use('/images', (req, res, next) => {
    if (currentSession) {
        const imagePath = path.join(SESSIONS_DIR, currentSession, 'images', req.path);
        if (fs.existsSync(imagePath)) {
            return res.sendFile(imagePath);
        }
    }
    res.status(404).send('Image not found');
});

// الحصول على قائمة الجلسات
app.get('/api/sessions', (req, res) => {
    try {
        const sessions = [];
        const dirs = fs.readdirSync(SESSIONS_DIR);

        for (const dir of dirs) {
            const sessionPath = path.join(SESSIONS_DIR, dir);
            const infoPath = path.join(sessionPath, 'info.json');

            if (fs.existsSync(infoPath)) {
                const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
                const stat = fs.statSync(sessionPath);

                // حساب حجم المجلد
                const size = getDirSize(sessionPath);

                sessions.push({
                    id: dir,
                    name: info.name || dir,
                    category: info.category || '',
                    itemsCount: info.itemsCount || 0,
                    createdAt: info.createdAt,
                    updatedAt: stat.mtime,
                    size: size
                });
            }
        }

        // ترتيب حسب آخر تحديث
        sessions.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

        res.json({ sessions, currentSession });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// إنشاء جلسة جديدة
app.post('/api/sessions', (req, res) => {
    try {
        const { name, category } = req.body;
        const sessionId = generateSessionId();
        const sessionPath = path.join(SESSIONS_DIR, sessionId);
        const imagesPath = path.join(sessionPath, 'images');

        fs.mkdirSync(sessionPath);
        fs.mkdirSync(imagesPath);

        const info = {
            name: name || 'جلسة جديدة',
            category: category || '',
            itemsCount: 0,
            createdAt: new Date().toISOString()
        };

        fs.writeFileSync(path.join(sessionPath, 'info.json'), JSON.stringify(info, null, 2));
        fs.writeFileSync(path.join(sessionPath, 'items.json'), JSON.stringify({ category: category || '', items: [] }, null, 2));

        currentSession = sessionId;
        currentItems = [];
        currentCategory = category || '';

        res.json({ success: true, sessionId, name: info.name, category: info.category });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// تحميل جلسة موجودة
app.get('/api/sessions/:id', (req, res) => {
    try {
        const sessionId = req.params.id;
        const sessionPath = path.join(SESSIONS_DIR, sessionId);
        const itemsPath = path.join(sessionPath, 'items.json');

        if (!fs.existsSync(itemsPath)) {
            return res.status(404).json({ error: 'الجلسة غير موجودة' });
        }

        const data = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
        currentSession = sessionId;
        currentItems = data.items || [];
        currentCategory = data.category || '';

        const info = JSON.parse(fs.readFileSync(path.join(sessionPath, 'info.json'), 'utf8'));

        res.json({ success: true, items: currentItems, category: currentCategory, name: info.name });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// حذف جلسة
app.delete('/api/sessions/:id', (req, res) => {
    try {
        const sessionId = req.params.id;
        const sessionPath = path.join(SESSIONS_DIR, sessionId);

        if (!fs.existsSync(sessionPath)) {
            return res.status(404).json({ error: 'الجلسة غير موجودة' });
        }

        // حذف المجلد بالكامل
        fs.rmSync(sessionPath, { recursive: true, force: true });

        // إذا كانت الجلسة الحالية، نفرغها
        if (currentSession === sessionId) {
            currentSession = null;
            currentItems = [];
            currentCategory = '';
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// إعادة تسمية جلسة
app.put('/api/sessions/:id', (req, res) => {
    try {
        const sessionId = req.params.id;
        const { name, category } = req.body;
        const infoPath = path.join(SESSIONS_DIR, sessionId, 'info.json');

        if (!fs.existsSync(infoPath)) {
            return res.status(404).json({ error: 'الجلسة غير موجودة' });
        }

        const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        if (name !== undefined) info.name = name;
        if (category !== undefined) {
            info.category = category;
            currentCategory = category;
        }
        fs.writeFileSync(infoPath, JSON.stringify(info, null, 2));

        // تحديث ملف items.json أيضاً
        if (category !== undefined) {
            const itemsPath = path.join(SESSIONS_DIR, sessionId, 'items.json');
            const itemsData = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
            itemsData.category = category;
            fs.writeFileSync(itemsPath, JSON.stringify(itemsData, null, 2));
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// رفع ملف JSON وإنشاء جلسة جديدة
app.post('/api/upload', async (req, res) => {
    try {
        const { items, category, sessionName } = req.body;

        // إنشاء جلسة جديدة
        const sessionId = generateSessionId();
        const sessionPath = path.join(SESSIONS_DIR, sessionId);
        const imagesPath = path.join(sessionPath, 'images');

        fs.mkdirSync(sessionPath);
        fs.mkdirSync(imagesPath);

        currentSession = sessionId;
        currentItems = [];
        currentCategory = category || '';

        console.log(`\n📁 جلسة جديدة: ${sessionId}`);
        console.log(`📂 الفئة: ${category || 'غير محدد'}`);
        console.log(`📝 عدد العناصر: ${items.length}`);

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const newItem = {
                text: item.text || '',
                difficulty: item.difficulty || 2,
                image: null
            };

            // تحميل الصورة
            if (item.image) {
                try {
                    const filename = await downloadAndOptimizeImage(item.image, `item${i + 1}`, imagesPath);
                    newItem.image = filename;
                    console.log(`✓ عنصر ${i + 1} - ${item.text}: ${filename}`);
                } catch (err) {
                    console.log(`✗ عنصر ${i + 1} - ${item.text}: فشل التحميل - ${err.message}`);
                }
            }

            currentItems.push(newItem);
        }

        // حفظ البيانات
        const info = {
            name: sessionName || category || 'ملف مستورد',
            category: category || '',
            itemsCount: currentItems.length,
            createdAt: new Date().toISOString()
        };

        fs.writeFileSync(path.join(sessionPath, 'info.json'), JSON.stringify(info, null, 2));
        saveCurrentSession();

        console.log(`✅ تم إنشاء الجلسة بنجاح!\n`);

        res.json({ success: true, sessionId, items: currentItems, category: currentCategory, name: info.name });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// الحصول على العناصر الحالية
app.get('/api/items', (req, res) => {
    res.json({ items: currentItems, category: currentCategory, sessionId: currentSession });
});

// تحديث عنصر
app.put('/api/items/:index', (req, res) => {
    const index = parseInt(req.params.index);
    if (index >= 0 && index < currentItems.length) {
        const { field, value } = req.body;
        if (field && currentItems[index].hasOwnProperty(field)) {
            currentItems[index][field] = value;
            saveCurrentSession();
            res.json({ success: true });
        } else {
            res.status(400).json({ error: 'Invalid field' });
        }
    } else {
        res.status(404).json({ error: 'Item not found' });
    }
});

// حذف صورة
app.delete('/api/items/:index/image', (req, res) => {
    const index = parseInt(req.params.index);

    if (!currentSession) {
        return res.status(400).json({ error: 'لا توجد جلسة نشطة' });
    }

    if (index >= 0 && index < currentItems.length) {
        const filename = currentItems[index].image;

        if (filename) {
            const filepath = path.join(SESSIONS_DIR, currentSession, 'images', filename);
            if (fs.existsSync(filepath)) {
                fs.unlinkSync(filepath);
            }
            currentItems[index].image = null;
            saveCurrentSession();
        }

        res.json({ success: true });
    } else {
        res.status(404).json({ error: 'Item not found' });
    }
});

// إضافة عنصر جديد
app.post('/api/items', (req, res) => {
    if (!currentSession) {
        return res.status(400).json({ error: 'لا توجد جلسة نشطة' });
    }

    currentItems.push({
        text: '',
        difficulty: 2,
        image: null
    });

    saveCurrentSession();
    res.json({ success: true, index: currentItems.length - 1 });
});

// حذف عنصر
app.delete('/api/items/:index', (req, res) => {
    const index = parseInt(req.params.index);

    if (!currentSession) {
        return res.status(400).json({ error: 'لا توجد جلسة نشطة' });
    }

    if (index >= 0 && index < currentItems.length) {
        const item = currentItems[index];
        const imagesPath = path.join(SESSIONS_DIR, currentSession, 'images');

        // حذف الصورة المرتبطة
        if (item.image) {
            const filepath = path.join(imagesPath, item.image);
            if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
        }

        currentItems.splice(index, 1);
        renameImages();
        saveCurrentSession();

        res.json({ success: true });
    } else {
        res.status(404).json({ error: 'Item not found' });
    }
});

// رفع صورة من الجهاز
app.post('/api/items/:index/image', express.raw({ type: 'image/*', limit: '10mb' }), async (req, res) => {
    const index = parseInt(req.params.index);

    if (!currentSession) {
        return res.status(400).json({ error: 'لا توجد جلسة نشطة' });
    }

    if (index >= 0 && index < currentItems.length) {
        const imagesPath = path.join(SESSIONS_DIR, currentSession, 'images');

        // حذف الصورة القديمة
        const oldFilename = currentItems[index].image;
        if (oldFilename) {
            const oldPath = path.join(imagesPath, oldFilename);
            if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
        }

        try {
            const filename = await optimizeAndSaveImage(req.body, `item${index + 1}`, imagesPath);
            currentItems[index].image = filename;
            saveCurrentSession();
            res.json({ success: true, filename, path: `/images/${filename}` });
        } catch (err) {
            res.status(400).json({ error: 'فشل معالجة الصورة: ' + err.message });
        }
    } else {
        res.status(404).json({ error: 'Item not found' });
    }
});

// إضافة صورة من URL
app.post('/api/items/:index/image-url', async (req, res) => {
    const index = parseInt(req.params.index);
    const { url } = req.body;

    if (!currentSession) {
        return res.status(400).json({ error: 'لا توجد جلسة نشطة' });
    }

    if (index >= 0 && index < currentItems.length) {
        const imagesPath = path.join(SESSIONS_DIR, currentSession, 'images');

        // حذف الصورة القديمة
        const oldFilename = currentItems[index].image;
        if (oldFilename) {
            const oldPath = path.join(imagesPath, oldFilename);
            if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
        }

        try {
            const filename = await downloadAndOptimizeImage(url, `item${index + 1}`, imagesPath);
            currentItems[index].image = filename;
            saveCurrentSession();
            res.json({ success: true, filename, path: `/images/${filename}` });
        } catch (err) {
            res.status(400).json({ error: 'فشل تحميل الصورة: ' + err.message });
        }
    } else {
        res.status(404).json({ error: 'Item not found' });
    }
});

// تحميل ZIP
app.get('/api/download', (req, res) => {
    if (!currentSession) {
        return res.status(400).json({ error: 'لا توجد جلسة نشطة' });
    }

    const archive = archiver('zip', { zlib: { level: 9 } });
    const imagesPath = path.join(SESSIONS_DIR, currentSession, 'images');

    // اسم الملف بناءً على الفئة
    const filename = currentCategory ?
        `${currentCategory.replace(/[^a-zA-Z0-9\u0600-\u06FF]/g, '_')}.zip` :
        'image-challenge.zip';

    res.attachment(filename);
    archive.pipe(res);

    // إضافة ملف JSON
    const jsonContent = JSON.stringify({ category: currentCategory, items: currentItems }, null, 2);
    archive.append(jsonContent, { name: 'items.json' });

    // إضافة الصور
    for (const item of currentItems) {
        if (item.image) {
            const filepath = path.join(imagesPath, item.image);
            if (fs.existsSync(filepath)) {
                archive.file(filepath, { name: item.image });
            }
        }
    }

    archive.finalize();
});

// ===== الدوال المساعدة =====

function generateSessionId() {
    const now = new Date();
    const date = now.toISOString().split('T')[0];
    const time = now.toTimeString().split(' ')[0].replace(/:/g, '-');
    const random = Math.random().toString(36).substring(2, 6);
    return `${date}_${time}_${random}`;
}

function saveCurrentSession() {
    if (!currentSession) return;

    const sessionPath = path.join(SESSIONS_DIR, currentSession);
    const itemsPath = path.join(sessionPath, 'items.json');
    const infoPath = path.join(sessionPath, 'info.json');

    fs.writeFileSync(itemsPath, JSON.stringify({ category: currentCategory, items: currentItems }, null, 2));

    // تحديث عدد العناصر
    if (fs.existsSync(infoPath)) {
        const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        info.itemsCount = currentItems.length;
        info.category = currentCategory;
        fs.writeFileSync(infoPath, JSON.stringify(info, null, 2));
    }
}

function getDirSize(dirPath) {
    let size = 0;
    const files = fs.readdirSync(dirPath);

    for (const file of files) {
        const filePath = path.join(dirPath, file);
        const stat = fs.statSync(filePath);

        if (stat.isDirectory()) {
            size += getDirSize(filePath);
        } else {
            size += stat.size;
        }
    }

    return size;
}

function downloadImageBuffer(url) {
    return new Promise((resolve, reject) => {
        const protocol = url.startsWith('https') ? https : http;

        const request = protocol.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
            timeout: 30000
        }, (response) => {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
                downloadImageBuffer(response.headers.location)
                    .then(resolve)
                    .catch(reject);
                return;
            }

            if (response.statusCode !== 200) {
                reject(new Error(`HTTP ${response.statusCode}`));
                return;
            }

            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve(Buffer.concat(chunks)));
            response.on('error', reject);
        });

        request.on('error', reject);
        request.on('timeout', () => {
            request.destroy();
            reject(new Error('Timeout'));
        });
    });
}

async function downloadAndOptimizeImage(url, baseName, imagesPath) {
    const buffer = await downloadImageBuffer(url);
    return await optimizeAndSaveImage(buffer, baseName, imagesPath);
}

async function optimizeAndSaveImage(buffer, baseName, imagesPath) {
    let image = sharp(buffer);
    let metadata = await image.metadata();

    // التعامل مع صور SVG - تحويلها إلى PNG أولاً
    if (metadata.format === 'svg') {
        console.log(`  🔄 تحويل SVG إلى صورة نقطية...`);
        // تحويل SVG إلى PNG بدقة عالية أولاً
        const pngBuffer = await sharp(buffer, { density: 300 })
            .png()
            .toBuffer();

        // إعادة إنشاء الصورة من PNG buffer
        image = sharp(pngBuffer);
        metadata = await image.metadata();
        buffer = pngBuffer;
    }

    const hasAlpha = await checkHasAlpha(buffer, metadata);

    let resizeOptions = {};
    if (metadata.width > MAX_IMAGE_WIDTH || metadata.height > MAX_IMAGE_HEIGHT) {
        resizeOptions = {
            width: MAX_IMAGE_WIDTH,
            height: MAX_IMAGE_HEIGHT,
            fit: 'inside',
            withoutEnlargement: true
        };
    }

    let outputPath;
    let filename;

    if (hasAlpha) {
        filename = `${baseName}.png`;
        outputPath = path.join(imagesPath, filename);

        await image
            .resize(resizeOptions.width, resizeOptions.height, resizeOptions)
            .png({ compressionLevel: 9, palette: true })
            .toFile(outputPath);
    } else {
        filename = `${baseName}.jpg`;
        outputPath = path.join(imagesPath, filename);

        await image
            .resize(resizeOptions.width, resizeOptions.height, resizeOptions)
            .flatten({ background: { r: 255, g: 255, b: 255 } })
            .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
            .toFile(outputPath);
    }

    const originalSize = buffer.length;
    const newSize = fs.statSync(outputPath).size;
    const savings = ((1 - newSize / originalSize) * 100).toFixed(1);
    console.log(`  📦 ${filename}: ${formatSize(originalSize)} → ${formatSize(newSize)} (${savings}% أصغر)`);

    return filename;
}

async function checkHasAlpha(buffer, metadata) {
    if (metadata.format === 'jpeg' || metadata.format === 'jpg') {
        return false;
    }

    if (!metadata.hasAlpha) {
        return false;
    }

    try {
        const { data, info } = await sharp(buffer)
            .raw()
            .toBuffer({ resolveWithObject: true });

        if (info.channels === 4) {
            const pixelCount = info.width * info.height;
            const sampleSize = Math.min(1000, pixelCount);
            const step = Math.floor(pixelCount / sampleSize);

            for (let i = 0; i < pixelCount; i += step) {
                const alphaIndex = i * 4 + 3;
                if (data[alphaIndex] < 255) {
                    return true;
                }
            }
        }

        return false;
    } catch (err) {
        return false;
    }
}

function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function renameImages() {
    if (!currentSession) return;

    const imagesPath = path.join(SESSIONS_DIR, currentSession, 'images');

    for (let i = 0; i < currentItems.length; i++) {
        const item = currentItems[i];

        if (item.image) {
            const ext = item.image.split('.').pop();
            const newName = `item${i + 1}.${ext}`;
            if (item.image !== newName) {
                const oldPath = path.join(imagesPath, item.image);
                const newPath = path.join(imagesPath, newName);
                if (fs.existsSync(oldPath)) {
                    fs.renameSync(oldPath, newPath);
                }
                item.image = newName;
            }
        }
    }
}

app.listen(PORT, () => {
    console.log(`
╔═══════════════════════════════════════════════════╗
║         معالج صور تحدي الصور يعمل الآن!           ║
║         افتح المتصفح على:                         ║
║         http://localhost:${PORT}                     ║
║                                                   ║
║   📁 نظام الجلسات مفعّل                           ║
║   📦 تحسين الصور مفعّل                            ║
║   🎮 جاهز لاستقبال ملفات JSON                     ║
╚═══════════════════════════════════════════════════╝
    `);
});
