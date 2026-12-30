CREATE TABLE "monitor_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_alive_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "server_outages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"marked_down_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_seen" boolean DEFAULT true NOT NULL,
	"reason" varchar(20) NOT NULL,
	"streams" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "server_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"server_id" uuid NOT NULL,
	"version" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "player_version" varchar(100);--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "player_details" jsonb;--> statement-breakpoint
ALTER TABLE "server_outages" ADD CONSTRAINT "server_outages_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_versions" ADD CONSTRAINT "server_versions_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "server_outages_open_unique" ON "server_outages" USING btree ("server_id") WHERE "server_outages"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "server_outages_server_started_idx" ON "server_outages" USING btree ("server_id","started_at");--> statement-breakpoint
CREATE INDEX "server_versions_server_seen_idx" ON "server_versions" USING btree ("server_id","first_seen_at");