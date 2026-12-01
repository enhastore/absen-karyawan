const express = require('express');
const router = express.Router();
const { supabase } = require('../config/database');
const { authenticateToken, requireAdmin } = require('../middleware/auth');

router.get('/', authenticateToken, async (req, res) => {
  try {
    const { data: settings, error } = await supabase
      .from('settings')
      .select('*')
      .order('key', { ascending: true });

    if (error) throw error;
    const settingsMap = {};
    (settings || []).forEach(s => { settingsMap[s.key] = s.value; });
    res.json({ settings: settingsMap, raw: settings || [] });
  } catch (err) {
    console.error('Get settings error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.put('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const updates = req.body;
    const rows = Object.entries(updates).map(([key, value]) => ({
      key,
      value: String(value),
      updated_at: new Date().toISOString(),
    }));

    if (rows.length > 0) {
      const { error } = await supabase.from('settings').upsert(rows, { onConflict: 'key' });
      if (error) throw error;
    }

    res.json({ message: 'Pengaturan toko & operasional berhasil disimpan.' });
  } catch (err) {
    console.error('Update settings error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server saat menyimpan pengaturan.' });
  }
});

router.get('/shifts', authenticateToken, async (req, res) => {
  try {
    const { data: shifts, error } = await supabase
      .from('shifts')
      .select('*')
      .order('is_default', { ascending: false })
      .order('name', { ascending: true });

    if (error) throw error;
    res.json({ shifts: shifts || [] });
  } catch (err) {
    console.error('Get shifts error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.post('/shifts', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { name, start_time, end_time, late_tolerance } = req.body;
    if (!name || !start_time || !end_time) {
      return res.status(400).json({ error: 'Nama, jam mulai, dan jam selesai wajib diisi.' });
    }

    const { data: shift, error } = await supabase
      .from('shifts')
      .insert({
        name,
        start_time,
        end_time,
        late_tolerance: late_tolerance || 15,
      })
      .select()
      .single();

    if (error) throw error;
    res.status(201).json({ message: 'Shift berhasil ditambahkan.', shift });
  } catch (err) {
    console.error('Create shift error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.get('/notifications', authenticateToken, async (req, res) => {
  try {
    const [notifRes, unreadRes] = await Promise.all([
      supabase
        .from('notifications')
        .select('*')
        .eq('user_id', req.user.id)
        .order('created_at', { ascending: false })
        .limit(50),
      supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', req.user.id)
        .eq('is_read', 0),
    ]);

    if (notifRes.error) throw notifRes.error;
    res.json({
      notifications: notifRes.data || [],
      unread_count: unreadRes.count || 0,
    });
  } catch (err) {
    console.error('Get notifications error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.put('/notifications/read', authenticateToken, async (req, res) => {
  try {
    const { error } = await supabase
      .from('notifications')
      .update({ is_read: 1 })
      .eq('user_id', req.user.id)
      .eq('is_read', 0);

    if (error) throw error;
    res.json({ message: 'Semua notifikasi sudah dibaca.' });
  } catch (err) {
    console.error('Mark read notifications error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

module.exports = router;
