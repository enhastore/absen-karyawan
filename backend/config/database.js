const { supabase } = require('./supabase');

/**
 * Pure Supabase PostgreSQL database module.
 * All SQLite / ephemeral /tmp storage logic has been removed to guarantee
 * single-source-of-truth persistence across Vercel serverless containers.
 */
async function initDatabase() {
  if (!supabase) {
    throw new Error('Supabase client is not initialized.');
  }
  return supabase;
}

async function saveDatabaseAsync() {
  // No-op: writes persist immediately in Supabase PostgreSQL
  return true;
}

function saveDatabase() {
  // No-op: writes persist immediately in Supabase PostgreSQL
}

module.exports = {
  supabase,
  initDatabase,
  saveDatabase,
  saveDatabaseAsync,
};
