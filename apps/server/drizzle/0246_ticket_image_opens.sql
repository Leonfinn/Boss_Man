CREATE TABLE "ticket_image_opens" (
	"image_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_image_opens_image_id_agent_id_pk" PRIMARY KEY("image_id","agent_id")
);
--> statement-breakpoint
ALTER TABLE "ticket_image_opens" ADD CONSTRAINT "ticket_image_opens_image_id_ticket_images_id_fk" FOREIGN KEY ("image_id") REFERENCES "public"."ticket_images"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_image_opens" ADD CONSTRAINT "ticket_image_opens_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_image_opens" ADD CONSTRAINT "ticket_image_opens_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_image_opens_company_agent" ON "ticket_image_opens" USING btree ("company_id","agent_id");