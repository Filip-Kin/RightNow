CREATE TABLE "grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"consumer_pubkey" text NOT NULL,
	"wrapped_ephemeral_pub" text NOT NULL,
	"wrapped_nonce" text NOT NULL,
	"wrapped_ciphertext" text NOT NULL,
	"owner_blob" text NOT NULL,
	"owner_nonce" text NOT NULL,
	"created_at" timestamp (3) NOT NULL,
	"revoked_at" timestamp (3),
	"last_pull_at" timestamp (3),
	"backfill_complete" boolean DEFAULT false NOT NULL,
	CONSTRAINT "grants_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "grant_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"grant_id" uuid NOT NULL,
	"record_id" text NOT NULL,
	"ciphertext" text NOT NULL,
	"nonce" text NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp (3) NOT NULL,
	"received_at" timestamp (3) DEFAULT now() NOT NULL,
	CONSTRAINT "grant_records_grant_id_record_id_unique" UNIQUE("grant_id","record_id")
);
--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "grant_records" ADD CONSTRAINT "grant_records_grant_id_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."grants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "grants_user_idx" ON "grants" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "grant_records_grant_received_idx" ON "grant_records" USING btree ("grant_id","received_at");
