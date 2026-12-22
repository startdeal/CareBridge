-- A service's starting price had no currency of its own and was shown in the default currency, so changing the default
-- silently turned, say, INR 4,000 into USD 4,000. Each service now keeps the currency its price was set in. Existing
-- services get the default currency in use today; names, prices and everything else are untouched.
ALTER TABLE "Service" ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'INR';

UPDATE "Service" SET "currency" = s."value" #>> '{}'
FROM "Setting" s WHERE s."key" = 'currency' AND s."value" #>> '{}' ~ '^[A-Z]{3}$';
