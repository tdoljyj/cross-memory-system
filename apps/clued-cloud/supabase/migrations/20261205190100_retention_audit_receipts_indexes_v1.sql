-- clued-release: shrink receipt retention
create index if not exists resource_center_mutations_v1_receipt_id_idx
  on clued_private.resource_center_mutations_v1(receipt_id) where receipt_id is not null;
create index if not exists resource_center_mutations_v1_provider_attempt_receipt_id_idx
  on clued_private.resource_center_mutations_v1(provider_attempt_receipt_id) where provider_attempt_receipt_id is not null;
create index if not exists resource_center_mutations_v1_verified_receipt_id_v2_idx
  on clued_private.resource_center_mutations_v1(verified_receipt_id_v2) where verified_receipt_id_v2 is not null;
create index if not exists storage_jobs_v1_receipt_id_idx
  on clued_private.storage_jobs_v1(receipt_id) where receipt_id is not null;
create index if not exists storage_jobs_v1_grant_receipt_id_idx
  on clued_private.storage_jobs_v1(grant_receipt_id) where grant_receipt_id is not null;
create index if not exists storage_jobs_v1_dispatch_outcome_receipt_id_idx
  on clued_private.storage_jobs_v1(dispatch_outcome_receipt_id) where dispatch_outcome_receipt_id is not null;
create index if not exists owner_requests_v1_receipt_id_idx
  on clued_private.owner_requests_v1(receipt_id) where receipt_id is not null;
