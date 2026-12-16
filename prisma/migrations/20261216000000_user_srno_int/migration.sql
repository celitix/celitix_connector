-- user_srno becomes INT on every table. The foreign keys that include it are dropped
-- first (MySQL refuses to change a column a foreign key uses) and put back afterwards.
-- Every stored value is already digits only, so the conversion keeps all rows.

-- DropForeignKey
ALTER TABLE `events` DROP FOREIGN KEY `events_store_id_user_srno_fkey`;
ALTER TABLE `executions` DROP FOREIGN KEY `executions_event_id_user_srno_fkey`;
ALTER TABLE `message_rules` DROP FOREIGN KEY `message_rules_store_id_user_srno_fkey`;
ALTER TABLE `google_rows` DROP FOREIGN KEY `google_rows_store_id_user_srno_fkey`;

-- AlterTable
ALTER TABLE `stores` MODIFY `user_srno` INTEGER NOT NULL;
ALTER TABLE `oauth_states` MODIFY `user_srno` INTEGER NOT NULL;
ALTER TABLE `events` MODIFY `user_srno` INTEGER NOT NULL;
ALTER TABLE `executions` MODIFY `user_srno` INTEGER NOT NULL;
ALTER TABLE `messaging_settings` MODIFY `user_srno` INTEGER NOT NULL;
ALTER TABLE `message_rules` MODIFY `user_srno` INTEGER NOT NULL;
ALTER TABLE `activity_logs` MODIFY `user_srno` INTEGER NOT NULL;
ALTER TABLE `google_rows` MODIFY `user_srno` INTEGER NOT NULL;

-- AddForeignKey
ALTER TABLE `events` ADD CONSTRAINT `events_store_id_user_srno_fkey` FOREIGN KEY (`store_id`, `user_srno`) REFERENCES `stores`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE `executions` ADD CONSTRAINT `executions_event_id_user_srno_fkey` FOREIGN KEY (`event_id`, `user_srno`) REFERENCES `events`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE `message_rules` ADD CONSTRAINT `message_rules_store_id_user_srno_fkey` FOREIGN KEY (`store_id`, `user_srno`) REFERENCES `stores`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE `google_rows` ADD CONSTRAINT `google_rows_store_id_user_srno_fkey` FOREIGN KEY (`store_id`, `user_srno`) REFERENCES `stores`(`id`, `user_srno`) ON DELETE CASCADE ON UPDATE RESTRICT;
