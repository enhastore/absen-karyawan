const express = require('express');
const router = express.Router();
const { supabase } = require('../config/database');
const { authenticateToken, requireAdmin } = require('../middleware/auth');

router.get('/', authenticateToken, async (req, res) => {
  try {
    const [deptRes, userRes] = await Promise.all([
      supabase.from('departments').select('*').order('name', { ascending: true }),
      supabase.from('users').select('id, department_id').eq('is_active', 1),
    ]);

    if (deptRes.error) throw deptRes.error;
    if (userRes.error) throw userRes.error;

    const countMap = {};
    (userRes.data || []).forEach(u => {
      if (u.department_id) {
        countMap[u.department_id] = (countMap[u.department_id] || 0) + 1;
      }
    });

    const departments = (deptRes.data || []).map(d => ({
      ...d,
      employee_count: countMap[d.id] || 0,
    }));

    res.json({ departments });
  } catch (err) {
    console.error('Get departments error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { name, description } = req.body;
    if (!name) return res.status(400).json({ error: 'Nama departemen wajib diisi.' });

    const { data: dept, error } = await supabase
      .from('departments')
      .insert({ name: name.trim(), description: description || null })
      .select()
      .single();

    if (error) {
      if (error.code === '23505' || (error.message && error.message.toLowerCase().includes('unique'))) {
        return res.status(400).json({ error: 'Nama departemen sudah ada.' });
      }
      throw error;
    }

    res.status(201).json({ message: 'Departemen berhasil ditambahkan.', department: dept });
  } catch (err) {
    console.error('Create department error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { name, description } = req.body;
    const { data: dept, error } = await supabase
      .from('departments')
      .update({ name, description })
      .eq('id', req.params.id)
      .select()
      .single();

    if (error) throw error;
    res.json({ message: 'Departemen berhasil diupdate.', department: dept });
  } catch (err) {
    console.error('Update department error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { count, error: countErr } = await supabase
      .from('users')
      .select('id', { count: 'exact', head: true })
      .eq('department_id', req.params.id)
      .eq('is_active', 1);

    if (countErr) throw countErr;
    if (count > 0) {
      return res.status(400).json({ error: 'Tidak bisa menghapus departemen yang masih memiliki karyawan aktif.' });
    }

    const { error } = await supabase.from('departments').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ message: 'Departemen berhasil dihapus.' });
  } catch (err) {
    console.error('Delete department error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

module.exports = router;
