// Coarse in-memory rate limiter. Single instance, resets on restart - fine for
// this scale.
const windows = new Map<string, { count: number; resetAt: number }>();

export function rateLimited(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const e = windows.get(key);
    if (!e || e.resetAt <= now) { windows.set(key, { count: 1, resetAt: now + windowMs }); return false; }
    if (e.count >= limit) return true;
    e.count++;
    return false;
}
