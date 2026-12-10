ALTER TYPE "public"."karma_email_status" ADD VALUE 'skipped';--> statement-breakpoint
ALTER TYPE "public"."karma_email_status" ADD VALUE 'needs_review';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "rewear_phone_generation" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
CREATE FUNCTION public.rotate_rewear_phone_generation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
    IF OLD.phone IS DISTINCT FROM NEW.phone
        OR OLD.is_phone_verified IS DISTINCT FROM NEW.is_phone_verified THEN
        NEW.rewear_phone_generation := gen_random_uuid();
    END IF;
    RETURN NEW;
END;
$function$;--> statement-breakpoint
CREATE TRIGGER users_rotate_rewear_phone_generation
    BEFORE UPDATE OF phone, is_phone_verified ON public.users
    FOR EACH ROW EXECUTE FUNCTION public.rotate_rewear_phone_generation();--> statement-breakpoint
ALTER TABLE "karma_email_outbox"
    ALTER COLUMN "recipient_email" DROP NOT NULL,
    ADD COLUMN "channel" text DEFAULT 'email' NOT NULL,
    ADD COLUMN "recipient_phone" text,
    ADD COLUMN "phone_generation" uuid,
    ADD COLUMN "provider_message_id" text;--> statement-breakpoint
ALTER TABLE "karma_email_outbox" ADD CONSTRAINT "karma_email_outbox_destination_check" CHECK (
    ("channel" = 'email' AND "recipient_email" IS NOT NULL AND "recipient_phone" IS NULL AND "phone_generation" IS NULL)
    OR ("channel" = 'whatsapp' AND "recipient_email" IS NULL AND "recipient_phone" IS NOT NULL AND "phone_generation" IS NOT NULL)
);--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" DROP CONSTRAINT "rewear_pickup_requests_completed_outcome_check";--> statement-breakpoint
ALTER TABLE "rewear_pickup_requests" ADD CONSTRAINT "rewear_pickup_requests_completed_outcome_check" CHECK (
    "status" <> 'completed' OR (
        "customer_user_id" IS NOT NULL AND "collected_weight_kg" IS NOT NULL AND "recycled_weight_kg" IS NOT NULL AND
        "upcycled_weight_kg" IS NOT NULL AND "recycled_percentage" IS NOT NULL AND "upcycled_percentage" IS NOT NULL AND
        "awarded_points" IS NOT NULL AND "processed_by" IS NOT NULL AND "processed_at" IS NOT NULL
    )
);
