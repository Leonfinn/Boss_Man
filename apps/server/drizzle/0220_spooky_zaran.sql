ALTER TABLE "server_size_readings" ADD COLUMN "docker_images_bytes" bigint;--> statement-breakpoint
ALTER TABLE "server_size_readings" ADD COLUMN "docker_images_reclaimable_bytes" bigint;--> statement-breakpoint
ALTER TABLE "server_size_readings" ADD COLUMN "docker_build_cache_bytes" bigint;--> statement-breakpoint
ALTER TABLE "server_size_readings" ADD COLUMN "docker_build_cache_reclaimable_bytes" bigint;--> statement-breakpoint
ALTER TABLE "server_size_readings" ADD COLUMN "docker_volumes_bytes" bigint;--> statement-breakpoint
ALTER TABLE "server_size_readings" ADD COLUMN "docker_volumes_reclaimable_bytes" bigint;--> statement-breakpoint
ALTER TABLE "server_size_readings" ADD COLUMN "docker_containers_bytes" bigint;--> statement-breakpoint
ALTER TABLE "server_size_readings" ADD COLUMN "docker_containers_reclaimable_bytes" bigint;--> statement-breakpoint
ALTER TABLE "server_size_readings" ADD COLUMN "workspaces_bytes" bigint;