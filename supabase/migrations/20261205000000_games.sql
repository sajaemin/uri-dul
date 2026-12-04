-- A new heart-catching game score (docs coll 'games') can tell the other person when their best is beaten.
drop trigger if exists docs_notify_new on public.docs;
create trigger docs_notify_new after insert on public.docs
  for each row when (new.coll in ('yard', 'comments', 'feeds', 'games'))
  execute function private.on_doc_change();
