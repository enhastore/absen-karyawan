const express = require('express');
const router = express.Router();
const { supabase } = require('../config/database');
const { authenticateToken, requireAdmin } = require('../middleware/auth');

router.get('/', authenticateToken, async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let q = supabase.from('leave_requests').select('*');
    if (req.user.role !== 'admin') q = q.eq('user_id', req.user.id);
    if (status) q = q.eq('status', status);

    const [leaveRes, userRes, deptRes] = await Promise.all([
      q.order('created_at', { ascending: false }).range(offset, offset + parseInt(limit) - 1),
      supabase.from('users').select('id, name, employee_id, position, department_id'),
      supabase.from('departments').select('id, name'),
    ]);

    if (leaveRes.error) throw leaveRes.error;

    const userMap = {};
    (userRes.data || []).forEach(u => { userMap[u.id] = u; });
    const deptMap = {};
    (deptRes.data || []).forEach(d => { deptMap[d.id] = d.name; });

    const leaves = (leaveRes.data || []).map(lr => {
      const u = userMap[lr.user_id] || {};
      const approverId = lr.approved_by || lr.reviewed_by;
      const approver = approverId ? userMap[approverId] : null;
      return {
        ...lr,
        user_name: u.name || 'Karyawan',
        employee_id: u.employee_id || '-',
        position: u.position || '-',
        department_name: u.department_id ? (deptMap[u.department_id] || '-') : '-',
        approver_name: approver ? approver.name : null,
      };
    });

    res.json({ leaves });
  } catch (err) {
    console.error('Get leaves error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.post('/', authenticateToken, async (req, res) => {
  try {
    const { start_date, end_date, type, reason } = req.body;
    if (!start_date || !end_date || !type) {
      return res.status(400).json({ error: 'Tanggal dan tipe izin wajib diisi.' });
    }

    const { error: insErr } = await supabase.from('leave_requests').insert({
      user_id: req.user.id,
      start_date,
      end_date,
      type,
      reason: reason || '-',
    });
    if (insErr) throw insErr;

    const { data: admins } = await supabase
      .from('users')
      .select('id')
      .eq('role', 'admin')
      .eq('is_active', 1);

    if (admins && admins.length > 0) {
      await supabase.from('notifications').insert(
        admins.map(admin => ({
          user_id: admin.id,
          title: 'Pengajuan Izin Baru',
          message: `${req.user.name} mengajukan ${type}`,
          type: 'info',
        }))
      );
    }

    res.status(201).json({ message: 'Pengajuan izin berhasil dikirim.' });
  } catch (err) {
    console.error('Create leave error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

router.put('/:id/approve', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Status harus approved atau rejected.' });
    }

    const { data: leave, error: lErr } = await supabase
      .from('leave_requests')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();

    if (lErr) throw lErr;
    if (!leave) return res.status(404).json({ error: 'Pengajuan tidak ditemukan.' });

    const nowIso = new Date().toISOString();
    const { error: updErr } = await supabase
      .from('leave_requests')
      .update({
        status,
        approved_by: req.user.id,
        approved_at: nowIso,
        reviewed_by: req.user.id,
        reviewed_at: nowIso,
      })
      .eq('id', req.params.id);

    if (updErr) throw updErr;

    if (status === 'approved') {
      const start = new Date(leave.start_date);
      const end = new Date(leave.end_date);
      const leaveDates = [];
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        leaveDates.push({
          user_id: leave.user_id,
          date: d.toISOString().split('T')[0],
          status: 'leave',
          notes: `${leave.type}: ${leave.reason || '-'}`,
        });
      }
      if (leaveDates.length > 0) {
        await supabase.from('attendance').upsert(leaveDates, { onConflict: 'user_id,date' });
      }
    }

    await supabase.from('notifications').insert({
      user_id: leave.user_id,
      title: `Izin ${status === 'approved' ? 'Disetujui' : 'Ditolak'}`,
      message: `Pengajuan ${leave.type} Anda telah ${status === 'approved' ? 'disetujui' : 'ditolak'}.`,
      type: status === 'approved' ? 'success' : 'warning',
    });

    res.json({ message: `Pengajuan izin berhasil ${status === 'approved' ? 'disetujui' : 'ditolak'}.` });
  } catch (err) {
    console.error('Approve leave error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

module.exports = router;
