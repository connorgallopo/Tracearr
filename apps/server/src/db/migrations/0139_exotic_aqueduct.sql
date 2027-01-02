DROP INDEX "server_users_user_server_unique";--> statement-breakpoint
ALTER TABLE "server_users" ADD COLUMN "folding_into_id" uuid;--> statement-breakpoint
ALTER TABLE "server_users" ADD CONSTRAINT "server_users_folding_into_id_server_users_id_fk" FOREIGN KEY ("folding_into_id") REFERENCES "public"."server_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "server_users_folding_idx" ON "server_users" USING btree ("folding_into_id") WHERE "server_users"."folding_into_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "server_users_user_server_unique" ON "server_users" USING btree ("user_id","server_id") WHERE "server_users"."folding_into_id" IS NULL;