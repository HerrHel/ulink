-- Bounded, single-snapshot reads for the foreground sync loop. Null means paginate that table.
CREATE OR REPLACE FUNCTION public.sync_delta_v1(p_since timestamptz, p_known text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  owner_id text := auth.uid();
  result jsonb;
  part jsonb[];
  item jsonb;
  bytes integer;
  tag text;
BEGIN
  IF owner_id IS NULL OR p_since IS NULL THEN
    RAISE EXCEPTION 'missing sync context';
  END IF;
  result := jsonb_build_object('owner', owner_id);

  part := '{}';
  bytes := 0;
  FOR item IN SELECT to_jsonb(r) FROM public.bookmarks r
    WHERE r.user_id = owner_id AND r.updated_at > p_since
    ORDER BY r.updated_at, r.id LIMIT 65
  LOOP
    bytes := bytes + octet_length(item::text);
    IF cardinality(part) >= 64 OR bytes > 65536 THEN
      part := NULL;
      EXIT;
    END IF;
    part := array_append(part, item);
  END LOOP;
  result := result || jsonb_build_object('bookmarks', part);

  part := '{}';
  bytes := 0;
  FOR item IN SELECT to_jsonb(r) FROM public.categories r
    WHERE r.user_id = owner_id AND r.updated_at > p_since
    ORDER BY r.updated_at, r.id LIMIT 65
  LOOP
    bytes := bytes + octet_length(item::text);
    IF cardinality(part) >= 64 OR bytes > 65536 THEN
      part := NULL;
      EXIT;
    END IF;
    part := array_append(part, item);
  END LOOP;
  result := result || jsonb_build_object('categories', part);

  part := '{}';
  bytes := 0;
  FOR item IN SELECT to_jsonb(r) FROM public.custom_attributes r
    WHERE r.user_id = owner_id AND r.updated_at > p_since
    ORDER BY r.updated_at, r.id LIMIT 65
  LOOP
    bytes := bytes + octet_length(item::text);
    IF cardinality(part) >= 64 OR bytes > 65536 THEN
      part := NULL;
      EXIT;
    END IF;
    part := array_append(part, item);
  END LOOP;
  result := result || jsonb_build_object('custom_attributes', part);

  part := '{}';
  bytes := 0;
  FOR item IN SELECT to_jsonb(r) FROM public.sibling_groups r
    WHERE r.user_id = owner_id AND r.updated_at > p_since
    ORDER BY r.updated_at, r.id LIMIT 65
  LOOP
    bytes := bytes + octet_length(item::text);
    IF cardinality(part) >= 64 OR bytes > 65536 THEN
      part := NULL;
      EXIT;
    END IF;
    part := array_append(part, item);
  END LOOP;
  result := result || jsonb_build_object('sibling_groups', part);

  -- Validate the entire overlap window, including tombstones. Never treats a tag as a cursor.
  tag := md5(result::text);
  IF tag = p_known THEN
    RETURN jsonb_build_object('owner', owner_id, 'unchanged', tag);
  END IF;
  RETURN result || jsonb_build_object('tag', tag);
END;
$$;
REVOKE ALL ON FUNCTION public.sync_delta_v1(timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_delta_v1(timestamptz, text) TO authenticated;
