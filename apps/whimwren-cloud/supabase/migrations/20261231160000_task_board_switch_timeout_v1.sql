-- The board switch moves every task of a project in one transaction. On the Whimwren project (297 open tasks)
-- the confirm call ran past the 8s statement_timeout of the authenticated role and rolled back (57014).
-- Only this function gets a longer limit; the role limit stays as it is. PostgREST applies a function's
-- statement_timeout to the RPC request.
set local lock_timeout = '5s';

alter function public.whimwren_task_board_switch_v1(jsonb) set statement_timeout = '60s';
notify pgrst, 'reload schema';
