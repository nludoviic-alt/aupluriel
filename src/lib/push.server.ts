// Web Push sender — the counterpart to email.server.ts, but delivers even
// when the phone is locked (real OS-level notification via the browser's
// push service, handled in the background by public/sw.js's 'push' listener).
// On iOS this only works if the site was added to the Home Screen; a plain
// Safari tab cannot receive push at all (WebKit restriction, iOS 16.4+).

import webpush from "web-push";
import { getDb } from "./db.server";

let configured = false;
let configurationWarningLogged = false;

function ensureConfigured(): boolean {
  if (configured) return true;
  const publicKey = process.env.VITE_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT;
  if (!publicKey || !privateKey || !subject) {
    if (!configurationWarningLogged) {
      console.error("[push] VAPID configuration missing; push delivery disabled");
      configurationWarningLogged = true;
    }
    return false;
  }
  webpush.setVapidDetails(subject, publicKey, privateKey);
  configured = true;
  return true;
}

interface PushPayload {
  title: string;
  body: string;
  url?: string;
}

interface SubscriptionRow {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type NotificationCategory = "trade" | "risk" | "system" | "signal" | "market" | "chat";

/** User notification policy: every CLOSED trade result (win or loss, any
 * preset) is actionable. Opens, risk/system alerts and signals stay in server
 * logs and safety_alerts and never reach the user's inbox, push device, or
 * Telegram. (Widened from Scalping-only on 2026-11-20 at the account owner's
 * request, when Flux24 and Volatility 75 started trading in demo.) */
export function isClosedTradeResult(title: string, category: NotificationCategory): boolean {
  return category === "trade" && /Trade fermé (gagnant|perdant)/i.test(title);
}

// All core notification categories enabled for push & in-app center
const ENABLED_CATEGORIES = new Set<NotificationCategory>([
  "trade",
  "risk",
  "signal",
  "system",
  "market",
  "chat",
]);

export function recordNotification(
  userId: number,
  title: string,
  body: string,
  url?: string,
  category: NotificationCategory = "system",
): number | null {
  if (!isClosedTradeResult(title, category)) return null;
  try {
    const result = getDb()
      .prepare(
        `
      INSERT INTO user_notifications (user_id, title, body, url, category, is_read, created_at)
      VALUES (?, ?, ?, ?, ?, 0, unixepoch())
    `,
      )
      .run(userId, title, body, url ?? null, category);
    return Number(result.lastInsertRowid);
  } catch (e) {
    console.error("[notifications] Failed to record notification:", (e as Error).message);
    return null;
  }
}

/**
 * Sends to every device this user subscribed from and records in in-app notification center.
 */
export async function sendPushToUser(
  userId: number,
  payload: PushPayload & { category?: NotificationCategory },
): Promise<void> {
  if (!isClosedTradeResult(payload.title, payload.category ?? "system")) return;
  if (!ENABLED_CATEGORIES.has(payload.category ?? "system")) return;

  // Always record in in-app Notification Center so the user never loses a message
  const notificationId = recordNotification(
    userId,
    payload.title,
    payload.body,
    payload.url,
    payload.category ?? "system",
  );

  if (!ensureConfigured()) return; // VAPID not configured — silently skip, like Resend without a key

  const subs = getDb()
    .prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?")
    .all(userId) as SubscriptionRow[];
  if (!subs.length) return;

  console.info(`[push] Sending notification to ${subs.length} device(s) for user ${userId}`);

  // Always open the readable notification detail first. Its saved `url` is
  // exposed as an explicit secondary action (e.g. “Préparer l’ordre”), so a
  // mobile push cannot throw the user into a generic app screen and lose the
  // actual reason/context of the notification.
  const url = notificationId ? `/notifications?notification=${notificationId}` : "/notifications";
  const body = JSON.stringify({ ...payload, url, notificationId });
  await Promise.allSettled(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body,
        );
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          console.warn(
            `[push] Subscription expired (${status}); removing endpoint ending ${sub.endpoint.slice(-24)}`,
          );
          getDb().prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(sub.endpoint);
        } else {
          console.error(
            `[push] Échec d'envoi pour user ${userId} (status ${status ?? "unknown"}): ${(e as Error).message}`,
          );
        }
      }
    }),
  );
}

/** Sends an explicit device test without applying trade notification policy. */
export async function sendTestPushToUser(userId: number): Promise<boolean> {
  if (!ensureConfigured()) return false;
  const subs = getDb()
    .prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?")
    .all(userId) as SubscriptionRow[];
  if (!subs.length) return false;

  const body = JSON.stringify({
    title: "Notifications actives",
    body: "Le Push Au Pluriel fonctionne sur cet appareil.",
    url: "/notifications",
  });
  let delivered = false;
  await Promise.allSettled(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body,
        );
        delivered = true;
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          console.warn(
            `[push] Test subscription expired (${status}); removing endpoint ending ${sub.endpoint.slice(-24)}`,
          );
          getDb().prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(sub.endpoint);
        } else {
          console.error(
            `[push] Test delivery failed for user ${userId} (status ${status ?? "unknown"}): ${(e as Error).message}`,
          );
        }
      }
    }),
  );
  return delivered;
}
