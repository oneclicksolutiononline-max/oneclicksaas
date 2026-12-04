# Proforma payment policy (pending gateway integration)
- Client-facing payment links belong to submitted proformas only. Tax invoices and receipts have no collection QR.
- Stable branded HTTPS link uses an opaque per-proforma identifier, not a UPI address or customer data. No SaaS access is granted.
- Bind an immutable amount in integer minor units and currency to each proforma; reject partial, excess and duplicate collection. Use verified provider-side fixed-amount orders and a single-use payment link. Do not use editable UPI intents as a substitute.
- Verify payment at the server against provider signature, amount, currency, status and order identity. Idempotent processing must atomically close the proforma and record the receipt; reconcile exceptional mismatches/refunds separately.
- Changing a merchant's payment destination must use a verified authorized payment-provider configuration, not an unverified UPI ID. Previously printed dynamic links resolve current approved configuration; raw UPI QR images already distributed cannot be changed.
- For prepaid subscriptions, payment verification precedes service activation and tax invoice issuance. GST statutory invoice deadlines and advance receipt voucher obligations override an unconditional payment-first rule.
- No gateway account, live link, merchant credential, webhook or automatic payment confirmation is configured by this change. Existing manual billing and statutory invoice issue remain available until the new workflow is validated.
