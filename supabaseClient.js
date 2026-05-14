const supabaseUrl = "https://crpcupufaufrqaiwilcj.supabase.co";
const supabaseKey = "sb_publishable_-F0C04d7xDhwQG17hML29w_ySvkh5QJ";

function unavailableError() {
  return { message: "Supabase client unavailable. Check internet/CDN access." };
}

function createUnavailableQuery() {
  const state = { single: false };

  const qb = {
    select() { return qb; },
    insert() { return qb; },
    update() { return qb; },
    delete() { return qb; },
    upsert() { return qb; },
    order() { return qb; },
    limit() { return qb; },
    gte() { return qb; },
    eq() { return qb; },
    in() { return qb; },
    maybeSingle() { state.single = true; return qb; },
    then(resolve) {
      resolve({ data: state.single ? null : [], error: unavailableError() });
    }
  };

  return qb;
}

function createFallbackClient() {
  return {
    from() {
      return createUnavailableQuery();
    },
    auth: {
      async signInWithPassword() {
        return { data: { user: null }, error: unavailableError() };
      },
      async getSession() {
        return { data: { session: null }, error: null };
      },
      async signOut() {
        return { error: null };
      }
    },
    storage: {
      from() {
        return {
          async upload() {
            return { error: unavailableError() };
          },
          getPublicUrl() {
            return { data: { publicUrl: "" } };
          }
        };
      }
    }
  };
}

let client = createFallbackClient();

try {
  const mod = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
  client = mod.createClient(supabaseUrl, supabaseKey);
} catch {
  client = createFallbackClient();
}

export { client };
export const STORAGE_BUCKET = "product-images";
