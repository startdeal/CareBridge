-- Payment providers (mock, Razorpay) and modes (test, live). Additive.
ALTER TABLE "Payment" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'test';
-- Razorpay payments made so far were test or live by their key; none exist outside development.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_provider_known" CHECK ("provider" IN ('MOCK', 'RAZORPAY'));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_mode_known" CHECK ("mode" IN ('test', 'live'));
-- Webhook event IDs are now kept per provider.
UPDATE "PaymentWebhookEvent" SET "id" = 'razorpay:' || "id" WHERE "id" NOT LIKE '%:%';
