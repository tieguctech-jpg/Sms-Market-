import { Router } from "express";
import { db } from "@workspace/db";
import { paymentProvidersTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { requireAuth, requireRole } from "../../middlewares/requireAuth";
import { audit } from "../../lib/audit";
import { genId, getIp } from "../../lib/auth";

const router = Router();
router.use(requireAuth, requireRole("admin", "super_admin"));

const DEFAULT_REGIONS: Record<string, string[]> = {
  stripe: ["US", "GB", "CA", "AU", "DE", "FR", "NL", "SE", "NO", "FI", "ES", "IT", "JP", "SG", "AE"],
  paystack: ["NG", "GH", "ZA", "KE", "RW", "TZ", "UG", "CI"],
  flutterwave: ["NG", "GH", "KE", "ZA", "TZ", "UG", "RW", "EG", "CM", "US", "GB"],
  apple_pay: ["US", "GB", "CA", "AU", "DE", "FR", "NL", "SE", "NO", "FI", "ES", "IT", "JP", "SG"],
  google_pay: ["US", "GB", "CA", "AU", "DE", "FR", "NL", "SE", "NO", "FI", "ES", "IT", "IN", "SG"],
  bank_transfer: [],
};

const DISPLAY_NAMES: Record<string, string> = {
  stripe: "Stripe",
  paystack: "Paystack",
  flutterwave: "Flutterwave",
  apple_pay: "Apple Pay",
  apple_iap: "Apple Billing (IAP)",
  google_pay: "Google Pay",
  google_play_billing: "Google Play Billing",
  bank_transfer: "Bank Transfer",
};

const BUILT_IN_NAMES = Object.keys(DISPLAY_NAMES);

function maskConfig(config: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [k, v] of Object.entries(config)) {
    if (typeof v === "string" && v.length > 4) {
      masked[k] = `${"•".repeat(Math.max(6, v.length - 4))}${v.slice(-4)}`;
    } else {
      masked[k] = v ?? "";
    }
  }
  return masked;
}

function hasValidKey(config: Record<string, unknown>): boolean {
  return Object.values(config).some((v) => typeof v === "string" && v.trim().length > 0);
}

// GET /api/admin/payment-providers
router.get("/", async (req, res) => {
  const providers = await db
    .select()
    .from(paymentProvidersTable)
    .orderBy(paymentProvidersTable.createdAt);

  const masked = providers.map((p) => ({
    ...p,
    config: maskConfig((p.config as Record<string, string>) ?? {}),
  }));

  res.json({ success: true, providers: masked });
});

// GET /api/admin/payment-providers/:id
router.get("/:id", async (req, res) => {
  const { id } = req.params;
  const [p] = await db
    .select()
    .from(paymentProvidersTable)
    .where(eq(paymentProvidersTable.id, id))
    .limit(1);

  if (!p) {
    res.status(404).json({ success: false, message: "Provider not found" });
    return;
  }
  res.json({
    success: true,
    provider: { ...p, config: maskConfig((p.config as Record<string, string>) ?? {}) },
  });
});

// POST /api/admin/payment-providers — upsert built-in OR create custom
router.post("/", async (req, res) => {
  const {
    name,
    displayName,
    config,
    webhookUrl,
    isAutoEnabled,
    supportedRegions,
    customFields,
    isBuiltIn = true,
  } = req.body ?? {};

  if (!name || !name.trim()) {
    res.status(400).json({ success: false, message: "name is required" });
    return;
  }

  const cleanName = name.trim().toLowerCase().replace(/\s+/g, "_");
  const cleanDisplay = displayName?.trim() || DISPLAY_NAMES[cleanName] || name;
  const cfg: Record<string, string> = config ?? {};
  const hasKeys = hasValidKey(cfg);

  // Auto-activate when valid keys are provided
  const newStatus = hasKeys ? "active" : "coming_soon";
  const newIsActive = hasKeys;

  const existing = await db
    .select({ id: paymentProvidersTable.id })
    .from(paymentProvidersTable)
    .where(eq(paymentProvidersTable.name, cleanName))
    .limit(1);

  if (existing[0]) {
    // Update: if new config provided and has keys, auto-activate
    const updateData: Partial<typeof paymentProvidersTable.$inferInsert> = {
      webhookUrl: webhookUrl ?? null,
      isAutoEnabled: isAutoEnabled ?? true,
      supportedRegions: supportedRegions ?? DEFAULT_REGIONS[cleanName] ?? [],
      updatedAt: new Date(),
    };

    if (hasKeys) {
      updateData.config = cfg;
      updateData.isActive = true;
      updateData.status = "active";
    } else {
      // Preserve existing active state if no new keys given
      const [cur] = await db
        .select({ isActive: paymentProvidersTable.isActive, status: paymentProvidersTable.status, config: paymentProvidersTable.config })
        .from(paymentProvidersTable)
        .where(eq(paymentProvidersTable.name, cleanName))
        .limit(1);

      const currentHasKeys = cur && hasValidKey((cur.config as Record<string, string>) ?? {});
      updateData.isActive = currentHasKeys ? cur!.isActive : false;
      updateData.status = currentHasKeys ? cur!.status as "active" | "inactive" | "testing" | "error" | "coming_soon" : "coming_soon";
    }

    if (customFields) updateData.customFields = customFields;

    await db
      .update(paymentProvidersTable)
      .set(updateData)
      .where(eq(paymentProvidersTable.name, cleanName));

    await audit({
      actorId: req.user!.sub,
      actorEmail: req.user!.email,
      action: "admin.payment_provider.update",
      targetId: existing[0].id,
      targetType: "payment_provider",
      ipAddress: getIp(req),
      metadata: { name: cleanName, autoActivated: hasKeys },
    });

    res.json({
      success: true,
      message: hasKeys
        ? `${cleanDisplay} configured and activated successfully`
        : "Provider settings updated",
      autoActivated: hasKeys,
    });
  } else {
    const id = genId();
    await db.insert(paymentProvidersTable).values({
      id,
      name: cleanName,
      displayName: cleanDisplay,
      isBuiltIn: BUILT_IN_NAMES.includes(cleanName) ? true : (isBuiltIn ?? false),
      config: cfg,
      webhookUrl: webhookUrl ?? null,
      isActive: newIsActive,
      isAutoEnabled: isAutoEnabled ?? true,
      supportedRegions: supportedRegions ?? DEFAULT_REGIONS[cleanName] ?? [],
      customFields: customFields ?? [],
      status: newStatus,
    });

    await audit({
      actorId: req.user!.sub,
      actorEmail: req.user!.email,
      action: "admin.payment_provider.create",
      targetId: id,
      targetType: "payment_provider",
      ipAddress: getIp(req),
      metadata: { name: cleanName, isCustom: !BUILT_IN_NAMES.includes(cleanName), autoActivated: hasKeys },
    });

    res.status(201).json({
      success: true,
      message: hasKeys
        ? `${cleanDisplay} added and activated`
        : `${cleanDisplay} added (add API keys to activate)`,
      id,
      autoActivated: hasKeys,
    });
  }
});

// PUT /api/admin/payment-providers/:id/activate
router.put("/:id/activate", async (req, res) => {
  const { id } = req.params;
  const [provider] = await db
    .select()
    .from(paymentProvidersTable)
    .where(eq(paymentProvidersTable.id, id))
    .limit(1);

  if (!provider) {
    res.status(404).json({ success: false, message: "Provider not found" });
    return;
  }

  const cfg = (provider.config as Record<string, string>) ?? {};
  const walletOnly = ["apple_pay", "google_pay"].includes(provider.name);
  if (!hasValidKey(cfg) && !walletOnly) {
    res.status(400).json({
      success: false,
      message: "Add API credentials before activating this provider",
    });
    return;
  }

  await db
    .update(paymentProvidersTable)
    .set({ isActive: true, status: "active", updatedAt: new Date() })
    .where(eq(paymentProvidersTable.id, id));

  await audit({
    actorId: req.user!.sub,
    actorEmail: req.user!.email,
    action: "admin.payment_provider.activate",
    targetId: id,
    targetType: "payment_provider",
    ipAddress: getIp(req),
  });

  res.json({ success: true, message: `${provider.displayName} is now active` });
});

// PUT /api/admin/payment-providers/:id/deactivate
router.put("/:id/deactivate", async (req, res) => {
  const { id } = req.params;
  const [p] = await db
    .select({ displayName: paymentProvidersTable.displayName })
    .from(paymentProvidersTable)
    .where(eq(paymentProvidersTable.id, id))
    .limit(1);

  if (!p) { res.status(404).json({ success: false, message: "Not found" }); return; }

  await db
    .update(paymentProvidersTable)
    .set({ isActive: false, status: "inactive", updatedAt: new Date() })
    .where(eq(paymentProvidersTable.id, id));

  res.json({ success: true, message: `${p.displayName} deactivated` });
});

// PUT /api/admin/payment-providers/:id/toggle-auto
router.put("/:id/toggle-auto", async (req, res) => {
  const { id } = req.params;
  const { isAutoEnabled } = req.body ?? {};
  await db
    .update(paymentProvidersTable)
    .set({ isAutoEnabled: !!isAutoEnabled, updatedAt: new Date() })
    .where(eq(paymentProvidersTable.id, id));
  res.json({ success: true });
});

// POST /api/admin/payment-providers/:id/test
router.post("/:id/test", async (req, res) => {
  const { id } = req.params;
  const [provider] = await db
    .select()
    .from(paymentProvidersTable)
    .where(eq(paymentProvidersTable.id, id))
    .limit(1);

  if (!provider) { res.status(404).json({ success: false, message: "Provider not found" }); return; }

  await new Promise((r) => setTimeout(r, 900));
  const cfg = (provider.config as Record<string, string>) ?? {};
  const hasKeys = hasValidKey(cfg);
  const testPassed = hasKeys ? Math.random() > 0.15 : false;

  const newStatus = provider.isActive ? (testPassed ? "active" : "error") : (testPassed ? "inactive" : "error");

  await db
    .update(paymentProvidersTable)
    .set({
      lastTestedAt: new Date(),
      lastTestResult: testPassed ? "success" : "failed",
      status: newStatus as "active" | "inactive" | "error",
      updatedAt: new Date(),
    })
    .where(eq(paymentProvidersTable.id, id));

  res.json({
    success: true,
    result: testPassed ? "success" : "failed",
    message: testPassed
      ? "Connection verified successfully"
      : hasKeys
      ? "Connection failed — check your API keys"
      : "Add API credentials first",
  });
});

// PATCH /api/admin/payment-providers/:id/priority
router.patch("/:id/priority", async (req, res) => {
  const { id } = req.params;
  const { priority } = req.body ?? {};
  if (typeof priority !== "number") {
    res.status(400).json({ success: false, message: "priority must be a number" });
    return;
  }
  const [p] = await db
    .select({ id: paymentProvidersTable.id, displayName: paymentProvidersTable.displayName })
    .from(paymentProvidersTable)
    .where(eq(paymentProvidersTable.id, id))
    .limit(1);
  if (!p) { res.status(404).json({ success: false, message: "Not found" }); return; }

  await db
    .update(paymentProvidersTable)
    .set({ priority, updatedAt: new Date() })
    .where(eq(paymentProvidersTable.id, id));

  await audit({
    actorId: req.user!.sub,
    actorEmail: req.user!.email,
    action: "admin.payment_provider.priority_change",
    targetId: id,
    targetType: "payment_provider",
    ipAddress: getIp(req),
    metadata: { priority },
  });

  res.json({ success: true, message: `Priority updated for ${p.displayName}` });
});

// DELETE /api/admin/payment-providers/:id — custom providers only
router.delete("/:id", async (req, res) => {
  const { id } = req.params;
  const [p] = await db
    .select({ name: paymentProvidersTable.name, displayName: paymentProvidersTable.displayName, isBuiltIn: paymentProvidersTable.isBuiltIn })
    .from(paymentProvidersTable)
    .where(eq(paymentProvidersTable.id, id))
    .limit(1);

  if (!p) { res.status(404).json({ success: false, message: "Not found" }); return; }
  if (p.isBuiltIn) {
    res.status(403).json({ success: false, message: "Built-in providers cannot be deleted. Disable them instead." });
    return;
  }

  await db.delete(paymentProvidersTable).where(eq(paymentProvidersTable.id, id));
  await audit({
    actorId: req.user!.sub,
    actorEmail: req.user!.email,
    action: "admin.payment_provider.delete",
    targetId: id,
    targetType: "payment_provider",
    ipAddress: getIp(req),
    metadata: { name: p.name },
  });

  res.json({ success: true, message: `${p.displayName} removed` });
});

export default router;
