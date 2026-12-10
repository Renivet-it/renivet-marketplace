CREATE TYPE "public"."rewear_request_status" AS ENUM('pending', 'in_progress', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."karma_email_status" AS ENUM('pending', 'sending', 'sent', 'retryable', 'exhausted');--> statement-breakpoint
CREATE TYPE "public"."karma_ledger_type" AS ENUM('rewear_credit', 'checkout_debit', 'refund_credit', 'adjustment');--> statement-breakpoint
CREATE TYPE "public"."karma_redemption_status" AS ENUM('reserved', 'captured', 'released', 'partially_refunded', 'refunded', 'review_required');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "karma_email_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pickup_request_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"recipient_email" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "karma_email_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp DEFAULT now() NOT NULL,
	"last_error" text,
	"sent_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "karma_email_outbox_pickup_request_id_unique" UNIQUE("pickup_request_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "karma_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"type" "karma_ledger_type" NOT NULL,
	"points_delta" numeric(38, 0) NOT NULL,
	"source_type" text NOT NULL,
	"source_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"actor_user_id" text,
	"reason" text,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "karma_ledger_nonzero_delta_check" CHECK ("karma_ledger"."points_delta" <> 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "karma_redemptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"checkout_id" text NOT NULL,
	"user_id" text NOT NULL,
	"provider_order_id" text,
	"payment_id" text,
	"order_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checkout_payable_paise" integer NOT NULL,
	"points" numeric(38, 0) NOT NULL,
	"discount_paise" integer NOT NULL,
	"eligible_merchandise_paise" integer NOT NULL,
	"refunded_merchandise_paise" integer DEFAULT 0 NOT NULL,
	"restored_points" numeric(38, 0) DEFAULT '0' NOT NULL,
	"review_reason" text,
	"status" "karma_redemption_status" DEFAULT 'reserved' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "karma_redemptions_positive_points_check" CHECK ("karma_redemptions"."points" > 0),
	CONSTRAINT "karma_redemptions_amounts_check" CHECK ("karma_redemptions"."discount_paise" > 0 AND "karma_redemptions"."eligible_merchandise_paise" >= 0 AND "karma_redemptions"."refunded_merchandise_paise" >= 0 AND "karma_redemptions"."refunded_merchandise_paise" <= "karma_redemptions"."eligible_merchandise_paise" AND "karma_redemptions"."restored_points" >= 0 AND "karma_redemptions"."restored_points" <= "karma_redemptions"."points")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "karma_wallets" (
	"user_id" text PRIMARY KEY NOT NULL,
	"balance" numeric(38, 0) DEFAULT '0' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "karma_wallets_balance_nonnegative_check" CHECK ("karma_wallets"."balance" >= 0)
);
--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "status" "rewear_request_status" DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "customer_user_id" text;--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "registered_email" text;--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "collected_weight_kg" numeric(38, 18);--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "recycled_weight_kg" numeric(38, 18);--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "upcycled_weight_kg" numeric(38, 18);--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "recycled_percentage" numeric(38, 18);--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "upcycled_percentage" numeric(38, 18);--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "awarded_points" numeric(38, 0);--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "processed_by" text;--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD COLUMN "processed_at" timestamp;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "karma_email_outbox" ADD CONSTRAINT "karma_email_outbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "karma_ledger" ADD CONSTRAINT "karma_ledger_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "karma_redemptions" ADD CONSTRAINT "karma_redemptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "karma_wallets" ADD CONSTRAINT "karma_wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "karma_email_outbox_due_idx" ON "karma_email_outbox" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "karma_email_outbox_user_idx" ON "karma_email_outbox" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "karma_ledger_user_created_idx" ON "karma_ledger" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "karma_ledger_idempotency_idx" ON "karma_ledger" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "karma_ledger_source_idx" ON "karma_ledger" USING btree ("source_type","source_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "karma_redemptions_checkout_idx" ON "karma_redemptions" USING btree ("checkout_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "karma_redemptions_provider_order_idx" ON "karma_redemptions" USING btree ("provider_order_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "karma_redemptions_payment_idx" ON "karma_redemptions" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "karma_redemptions_user_idx" ON "karma_redemptions" USING btree ("user_id");--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "rewear_pickup_requests" ADD CONSTRAINT "rewear_pickup_requests_customer_user_id_users_id_fk" FOREIGN KEY ("customer_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rewear_pickup_requests_status_idx" ON "rewear_pickup_requests" USING btree ("status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rewear_pickup_requests_customer_user_id_idx" ON "rewear_pickup_requests" USING btree ("customer_user_id");--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD CONSTRAINT "rewear_pickup_requests_nonnegative_weights_check" CHECK (
        ("rewear_pickup_requests"."collected_weight_kg" IS NULL OR "rewear_pickup_requests"."collected_weight_kg" >= 0) AND
        ("rewear_pickup_requests"."recycled_weight_kg" IS NULL OR "rewear_pickup_requests"."recycled_weight_kg" >= 0) AND
        ("rewear_pickup_requests"."upcycled_weight_kg" IS NULL OR "rewear_pickup_requests"."upcycled_weight_kg" >= 0) AND
        ("rewear_pickup_requests"."recycled_weight_kg" IS NULL OR "rewear_pickup_requests"."upcycled_weight_kg" IS NULL OR "rewear_pickup_requests"."collected_weight_kg" IS NULL OR "rewear_pickup_requests"."recycled_weight_kg" + "rewear_pickup_requests"."upcycled_weight_kg" <= "rewear_pickup_requests"."collected_weight_kg")
    );--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD CONSTRAINT "rewear_pickup_requests_percentage_bounds_check" CHECK (
        ("rewear_pickup_requests"."recycled_percentage" IS NULL OR "rewear_pickup_requests"."recycled_percentage" BETWEEN 0 AND 100) AND
        ("rewear_pickup_requests"."upcycled_percentage" IS NULL OR "rewear_pickup_requests"."upcycled_percentage" BETWEEN 0 AND 100) AND
        ("rewear_pickup_requests"."recycled_percentage" IS NULL OR "rewear_pickup_requests"."upcycled_percentage" IS NULL OR "rewear_pickup_requests"."recycled_percentage" + "rewear_pickup_requests"."upcycled_percentage" <= 100)
    );--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD CONSTRAINT "rewear_pickup_requests_completed_outcome_check" CHECK (
        "rewear_pickup_requests"."status" <> 'completed' OR (
            "rewear_pickup_requests"."customer_user_id" IS NOT NULL AND "rewear_pickup_requests"."registered_email" IS NOT NULL AND
            "rewear_pickup_requests"."collected_weight_kg" IS NOT NULL AND "rewear_pickup_requests"."recycled_weight_kg" IS NOT NULL AND
            "rewear_pickup_requests"."upcycled_weight_kg" IS NOT NULL AND "rewear_pickup_requests"."recycled_percentage" IS NOT NULL AND
            "rewear_pickup_requests"."upcycled_percentage" IS NOT NULL AND "rewear_pickup_requests"."awarded_points" IS NOT NULL AND
            "rewear_pickup_requests"."processed_by" IS NOT NULL AND "rewear_pickup_requests"."processed_at" IS NOT NULL
        )
    );
