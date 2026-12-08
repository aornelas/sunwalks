CREATE TABLE "sun_sightings" (
	"date" date PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "photo_tags" ADD COLUMN "sun" text;--> statement-breakpoint
ALTER TABLE "photos" ADD COLUMN "taken_at_source" text;--> statement-breakpoint
-- Photos already on file: Google Photos times are the camera's. A Telegram
-- photo stamped at sunrise (to the millisecond, as computed) had no time of
-- its own; one stamped within seconds of arriving is its send time; the
-- rest came as files with EXIF.
UPDATE "photos" SET "taken_at_source" = CASE
	WHEN "id" NOT LIKE 'tg-%' THEN 'camera'
	WHEN extract(milliseconds FROM "taken_at")::int % 1000 <> 0 THEN 'sunrise'
	WHEN "created_at" - "taken_at" < interval '30 seconds' THEN 'sent'
	ELSE 'camera'
END WHERE "taken_at_source" IS NULL;
