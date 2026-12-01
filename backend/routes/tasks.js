const express = require('express');
const router = express.Router();
const { supabase } = require('../config/database');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { getWIBDate } = require('../config/timezone');

const PRIORITY_ORDER = { urgent: 1, high: 2, medium: 3, low: 4 };

// Helper to enrich task rows with assignee, creator, and department names
async function enrichTasks(tasks) {
  if (!tasks || tasks.length === 0) return [];
  const [userRes, deptRes] = await Promise.all([
    supabase.from('users').select('id, name, employee_id'),
    supabase.from('departments').select('id, name'),
  ]);
  const userMap = {};
  (userRes.data || []).forEach(u => { userMap[u.id] = u; });
  const deptMap = {};
  (deptRes.data || []).forEach(d => { deptMap[d.id] = d.name; });

  return tasks.map(t => ({
    ...t,
    assigned_name: t.assigned_to ? (userMap[t.assigned_to]?.name || null) : null,
    assigned_employee_id: t.assigned_to ? (userMap[t.assigned_to]?.employee_id || null) : null,
    creator_name: t.created_by ? (userMap[t.created_by]?.name || null) : null,
    department_name: t.department_id ? (deptMap[t.department_id] || null) : null,
  }));
}

// GET /api/tasks
router.get('/', authenticateToken, async (req, res) => {
  try {
    const { status, priority, assigned_to, department_id, search, page = 1, limit = 20 } = req.query;

    let q = supabase.from('tasks').select('*');
    if (req.user.role !== 'admin') q = q.eq('assigned_to', req.user.id);
    if (status) q = q.eq('status', status);
    if (priority) q = q.eq('priority', priority);
    if (assigned_to) q = q.eq('assigned_to', assigned_to);
    if (department_id) q = q.eq('department_id', department_id);

    const { data, error } = await q;
    if (error) throw error;

    let filtered = data || [];
    if (search) {
      const s = search.toLowerCase();
      filtered = filtered.filter(t =>
        (t.title && t.title.toLowerCase().includes(s)) ||
        (t.description && t.description.toLowerCase().includes(s))
      );
    }

    filtered.sort((a, b) => {
      const pa = PRIORITY_ORDER[a.priority] || 4;
      const pb = PRIORITY_ORDER[b.priority] || 4;
      if (pa !== pb) return pa - pb;
      return String(a.deadline || '9999-99-99').localeCompare(String(b.deadline || '9999-99-99'));
    });

    const total = filtered.length;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const paginated = filtered.slice(offset, offset + parseInt(limit));
    const tasks = await enrichTasks(paginated);

    res.json({
      tasks,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error('Get tasks error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// GET /api/tasks/summary
router.get('/summary', authenticateToken, async (req, res) => {
  try {
    let q = supabase.from('tasks').select('status, deadline');
    if (req.user.role !== 'admin') q = q.eq('assigned_to', req.user.id);

    const { data, error } = await q;
    if (error) throw error;

    const today = getWIBDate();
    const list = data || [];
    const todo = list.filter(t => t.status === 'todo').length;
    const inProgress = list.filter(t => t.status === 'in_progress').length;
    const done = list.filter(t => t.status === 'done').length;
    const overdue = list.filter(t => t.deadline && t.deadline < today && t.status !== 'done' && t.status !== 'cancelled').length;

    res.json({ todo, in_progress: inProgress, done, overdue, total: todo + inProgress + done });
  } catch (err) {
    console.error('Tasks summary error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// GET /api/tasks/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const { data: task, error } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();

    if (error) throw error;
    if (!task) return res.status(404).json({ error: 'Tugas tidak ditemukan.' });
    if (req.user.role !== 'admin' && task.assigned_to !== req.user.id) {
      return res.status(403).json({ error: 'Akses ditolak.' });
    }

    const [enriched] = await enrichTasks([task]);
    res.json({ task: enriched });
  } catch (err) {
    console.error('Get task by id error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// POST /api/tasks
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { title, description, assigned_to, department_id, priority, deadline } = req.body;
    if (!title) return res.status(400).json({ error: 'Judul tugas wajib diisi.' });

    const { data: created, error } = await supabase
      .from('tasks')
      .insert({
        title,
        description: description || null,
        assigned_to: assigned_to || null,
        department_id: department_id || null,
        created_by: req.user.id,
        priority: priority || 'medium',
        deadline: deadline || null,
      })
      .select()
      .single();

    if (error) throw error;

    if (assigned_to) {
      await supabase.from('notifications').insert({
        user_id: assigned_to,
        title: 'Tugas Baru',
        message: `Anda mendapat tugas baru: ${title}`,
        type: 'task',
      });
    }

    const [task] = await enrichTasks([created]);
    res.status(201).json({ message: 'Tugas berhasil dibuat.', task });
  } catch (err) {
    console.error('Create task error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// PUT /api/tasks/:id
router.put('/:id', authenticateToken, async (req, res) => {
  try {
    const { data: task, error: fetchErr } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!task) return res.status(404).json({ error: 'Tugas tidak ditemukan.' });

    const nowIso = new Date().toISOString();

    if (req.user.role !== 'admin') {
      if (task.assigned_to !== req.user.id) return res.status(403).json({ error: 'Akses ditolak.' });
      const { status } = req.body;
      if (!status) return res.status(400).json({ error: 'Hanya status yang bisa diupdate.' });

      const { error: updErr } = await supabase
        .from('tasks')
        .update({
          status,
          completed_at: status === 'done' ? nowIso : null,
          updated_at: nowIso,
        })
        .eq('id', req.params.id);
      if (updErr) throw updErr;
    } else {
      const { title, description, assigned_to, department_id, priority, status, deadline } = req.body;
      const { error: updErr } = await supabase
        .from('tasks')
        .update({
          title: title || task.title,
          description: description !== undefined ? description : task.description,
          assigned_to: assigned_to !== undefined ? (assigned_to || null) : task.assigned_to,
          department_id: department_id !== undefined ? (department_id || null) : task.department_id,
          priority: priority || task.priority,
          status: status || task.status,
          deadline: deadline !== undefined ? deadline : task.deadline,
          completed_at: status === 'done' ? nowIso : null,
          updated_at: nowIso,
        })
        .eq('id', req.params.id);
      if (updErr) throw updErr;

      if (assigned_to && assigned_to !== task.assigned_to) {
        await supabase.from('notifications').insert({
          user_id: assigned_to,
          title: 'Tugas Baru',
          message: `Anda mendapat tugas: ${title || task.title}`,
          type: 'task',
        });
      }
    }

    const { data: updated } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', req.params.id)
      .maybeSingle();

    const [enriched] = await enrichTasks([updated]);
    res.json({ message: 'Tugas berhasil diupdate.', task: enriched });
  } catch (err) {
    console.error('Update task error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// DELETE /api/tasks/:id
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('tasks')
      .delete()
      .eq('id', req.params.id)
      .select('id');

    if (error) throw error;
    if (!data || data.length === 0) return res.status(404).json({ error: 'Tugas tidak ditemukan.' });
    res.json({ message: 'Tugas berhasil dihapus.' });
  } catch (err) {
    console.error('Delete task error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

module.exports = router;
