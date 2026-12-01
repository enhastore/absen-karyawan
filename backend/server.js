require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { initDatabase } = require('./config/database');
const { seed } = require('./config/seed');
const { supabase } = require('./config/supabase');
const { autoCloseUnfinishedShifts } = require('./services/autoCloseService');
const { getWIBDate } = require('./config/timezone');

const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// Resolve admin path (support both root and backend directory execution)
const adminPath = fs.existsSync(path.join(__dirname, 'admin'))
  ? path.join(__dirname, 'admin')
  : path.join(__dirname, '..', 'admin');

// Ensure database is initialized and seeded before handling API requests
let dbReadyPromise = null;
function ensureDbReady() {
  if (!dbReadyPromise) {
    dbReadyPromise = (async () => {
      await initDatabase();
      await seed();
    })().catch(err => {
      console.error('ensureDbReady error:', err);
      dbReadyPromise = null;
    });
  }
  return dbReadyPromise;
}

// Middleware: avoid blocking /api/health if already warming up, run ensureDbReady on /api/*
app.use(async (req, res, next) => {
  if (req.path.startsWith('/api') && req.path !== '/api/health') {
    await ensureDbReady();
  }
  next();
});
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));


// Serve static files
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/admin', express.static(adminPath));
app.use(express.static(adminPath));

// API Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/attendance', require('./routes/attendance'));
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api/departments', require('./routes/departments'));
app.use('/api/leaves', require('./routes/leaves'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/ai', require('./routes/ai'));

// Health check, Supabase keep-alive ping & midnight 00:00 WIB auto-close
app.get('/api/health', async (req, res) => {
  let supabaseStatus = 'not_configured';
  let autoClosed = 0;
  if (supabase) {
    try {
      const { error } = await supabase.from('departments').select('id').limit(1);
      supabaseStatus = error ? `error: ${error.message}` : 'active';
      if (!error) {
        const resClose = await autoCloseUnfinishedShifts(getWIBDate(), { force: true });
        autoClosed = resClose.closedCount || 0;
      }
    } catch (e) {
      supabaseStatus = `exception: ${e.message}`;
    }
  }
  res.json({
    status: 'OK',
    supabase: supabaseStatus,
    auto_closed_shifts: autoClosed,
    timestamp: new Date().toISOString()
  });
});

// Serve admin/index.html on root
app.get('/', (req, res) => {
  const indexPath = path.join(adminPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.redirect('/admin');
});

// Serve download.html on /download
app.get('/download', (req, res) => {
  const downloadPath = path.join(adminPath, 'download.html');
  if (fs.existsSync(downloadPath)) {
    return res.sendFile(downloadPath);
  }
  res.redirect('/admin/download.html');
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Server Error:', err);
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'Ukuran file terlalu besar. Maksimal 5MB.' });
  }
  res.status(500).json({ error: 'Terjadi kesalahan pada server.' });
});

// Initialize database and start server
async function start() {
  try {
    await initDatabase();
    console.log('✅ Database initialized');
    
    // Run seed if needed
    if (!process.env.VERCEL) {
      await seed();
    }

    // Initialize Telegram Bot & AI Service if configured (only in persistent server, not serverless)
    if (!process.env.VERCEL) {
      try {
        const aiTelegramService = require('./services/aiTelegramService');
        const s = await aiTelegramService.getSettings();
        if (s.telegram_bot_token && (s.telegram_polling_active === 'true' || s.telegram_polling_active === '1')) {
          aiTelegramService.startPolling();
        }
      } catch (e) {
        console.warn('Telegram service startup note:', e.message);
      }
    }
    
    if (!process.env.VERCEL) {
      app.listen(PORT, () => {
        console.log(`
  ╔══════════════════════════════════════════════╗
  ║     🏢 SISTEM ABSENSI KARYAWAN              ║
  ║                                              ║
  ║     Server running on port ${PORT}              ║
  ║     Admin Panel: http://localhost:${PORT}/admin  ║
  ║     API Base:    http://localhost:${PORT}/api    ║
  ╚══════════════════════════════════════════════╝
        `);
      });
    }
  } catch (err) {
    console.error('Failed to start server:', err);
    if (!process.env.VERCEL) {
      process.exit(1);
    }
  }
}

// In Vercel serverless, ensure initDatabase and seed are called when module is loaded
if (process.env.VERCEL) {
  initDatabase()
    .then(() => seed())
    .catch(err => console.error('Vercel initDatabase/seed error:', err));
} else {
  start();
}

module.exports = app;
