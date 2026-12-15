/**
 * Legacy Supabase types. The Supabase project no longer exists and the app
 * does not read VITE_SUPABASE_* variables. These placeholders stay only so old
 * server-only modules and tests can still resolve their imports.
 */
export type UserRow = {
  id: string;
  email: string;
  is_paid: boolean;
  is_admin: boolean;
  created_at: string;
};

export type HostRobotKey = {
  key_code: string;
  ea_id: string | null;
  mentor_id: string | null;
  is_used: boolean;
  used_by_email: string | null;
  created_at: string;
};

export type UserSessionRow = {
  id: string;
  email: string;
  license_key: string | null;
  created_at: string;
};

export const supabaseConfigured = false;
export const supabase = null;
