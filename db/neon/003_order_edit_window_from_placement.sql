-- Migration 003: start customer edit windows when orders are placed.
-- Existing order history is preserved; old orders receive an already-expired deadline.
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS edit_deadline_at timestamptz;
UPDATE public.orders
SET edit_deadline_at = created_at + interval '2 minutes'
WHERE edit_deadline_at IS NULL;

CREATE OR REPLACE FUNCTION public.apply_table_order_edit(p_order_id uuid, p_table_id uuid, p_changes jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_req public.order_edit_requests%rowtype;
  v_item jsonb;
  v_menu public.menu_items%rowtype;
  v_qty int;
  v_total numeric(10,2):=0;
  v_edit_count integer;
  v_remaining integer;
  v_deadline timestamptz;
BEGIN
  IF jsonb_typeof(p_changes)<>'array' OR jsonb_array_length(p_changes)>50 OR jsonb_array_length(p_changes)=0 THEN
    RAISE EXCEPTION 'Invalid edit';
  END IF;
  SELECT * INTO v_order FROM public.orders
  WHERE id=p_order_id AND table_id=p_table_id AND status NOT IN ('served','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found'; END IF;
  IF coalesce(v_order.edit_count,0)>=3 THEN RAISE EXCEPTION 'Maximum of 3 successful edits reached'; END IF;

  v_deadline:=coalesce(v_order.edit_deadline_at,v_order.created_at+interval '2 minutes');
  IF v_order.edit_paused_at IS NOT NULL AND coalesce(v_order.edit_seconds_remaining,0)>0 THEN
    v_remaining:=greatest(0,least(120,coalesce(v_order.edit_seconds_remaining,0)));
  ELSE
    SELECT * INTO v_req FROM public.order_edit_requests
    WHERE order_id=p_order_id AND status='approved' AND approved_until>now()
    ORDER BY approved_at DESC LIMIT 1;
    IF NOT FOUND AND now()>v_deadline THEN
      RAISE EXCEPTION 'Edit window ended. Request staff approval.';
    ELSIF NOT FOUND AND v_order.edit_paused_at IS NOT NULL THEN
      RAISE EXCEPTION 'Staff approval is required to edit this order.';
    END IF;
    v_remaining:=NULL;
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_changes) LOOP
    IF coalesce(v_item->>'id','') !~ '^[0-9a-fA-F-]{36}$' OR coalesce(v_item->>'quantity','') !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'Invalid item or quantity';
    END IF;
    v_qty:=(v_item->>'quantity')::int;
    IF v_qty<1 OR v_qty>50 THEN RAISE EXCEPTION 'Quantity must be 1 to 50'; END IF;
    SELECT * INTO v_menu FROM public.menu_items
    WHERE id=(v_item->>'id')::uuid AND restaurant_id=v_order.restaurant_id AND is_available=true;
    IF NOT FOUND THEN RAISE EXCEPTION 'Menu item unavailable'; END IF;
    v_total:=v_total+v_menu.price*v_qty;
  END LOOP;

  DELETE FROM public.order_items WHERE order_id=p_order_id;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_changes) LOOP
    v_qty:=(v_item->>'quantity')::int;
    SELECT * INTO v_menu FROM public.menu_items
    WHERE id=(v_item->>'id')::uuid AND restaurant_id=v_order.restaurant_id AND is_available=true;
    INSERT INTO public.order_items(order_id,menu_item_id,item_name,quantity,unit_price)
    VALUES(p_order_id,v_menu.id,v_menu.name,v_qty,v_menu.price);
  END LOOP;

  UPDATE public.orders
  SET total=v_total,
      edit_count=coalesce(edit_count,0)+1,
      edit_deadline_at=CASE WHEN v_remaining IS NOT NULL THEN now()+make_interval(secs=>v_remaining) ELSE edit_deadline_at END,
      edit_paused_at=NULL,
      edit_seconds_remaining=NULL
  WHERE id=p_order_id
  RETURNING edit_count INTO v_edit_count;

  RETURN jsonb_build_object('order_id',p_order_id,'total',v_total,'status','updated','edit_count',v_edit_count,
    'timer_mode',CASE WHEN v_remaining IS NOT NULL THEN 'resumed' ELSE 'running' END,
    'seconds_remaining',v_remaining);
END;
$function$;

CREATE OR REPLACE FUNCTION public.pause_table_order_edit(p_order_id uuid, p_table_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_remaining integer;
  v_approved_until timestamptz;
  v_deadline timestamptz;
BEGIN
  SELECT * INTO v_order FROM public.orders
  WHERE id=p_order_id AND table_id=p_table_id AND status NOT IN ('served','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found'; END IF;
  IF v_order.edit_paused_at IS NOT NULL THEN
    RETURN jsonb_build_object('status','paused','seconds_remaining',coalesce(v_order.edit_seconds_remaining,0));
  END IF;
  SELECT approved_until INTO v_approved_until
  FROM public.order_edit_requests
  WHERE order_id=p_order_id AND status='approved' AND approved_until>now()
  ORDER BY approved_at DESC LIMIT 1;
  IF v_approved_until IS NOT NULL THEN
    RETURN jsonb_build_object('status','running','approved_until',v_approved_until);
  END IF;
  v_deadline:=coalesce(v_order.edit_deadline_at,v_order.created_at+interval '2 minutes');
  v_remaining:=greatest(0,ceil(extract(epoch FROM (v_deadline-now())))::integer);
  IF v_remaining=0 THEN RAISE EXCEPTION 'Edit window ended. Request staff approval'; END IF;
  UPDATE public.orders SET edit_deadline_at=v_deadline,edit_paused_at=now(),edit_seconds_remaining=v_remaining WHERE id=p_order_id;
  RETURN jsonb_build_object('status','paused','seconds_remaining',v_remaining);
END;
$function$;

CREATE OR REPLACE FUNCTION public.request_table_order_edit(p_order_id uuid, p_table_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_pending uuid;
  v_approved_until timestamptz;
  v_used integer;
  v_remaining integer;
  v_deadline timestamptz;
BEGIN
  SELECT * INTO v_order FROM public.orders
  WHERE id=p_order_id AND table_id=p_table_id AND status NOT IN ('served','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found'; END IF;
  SELECT id INTO v_pending FROM public.order_edit_requests
  WHERE order_id=p_order_id AND status='pending'
  ORDER BY requested_at DESC LIMIT 1;
  IF v_pending IS NOT NULL THEN
    v_used:=coalesce(v_order.edit_count,0);
    RETURN jsonb_build_object('status','pending','request_id',v_pending,'requests_used',v_used,'requests_remaining',greatest(0,3-v_used));
  END IF;
  SELECT approved_until INTO v_approved_until
  FROM public.order_edit_requests
  WHERE order_id=p_order_id AND status='approved' AND approved_until>now()
  ORDER BY approved_at DESC LIMIT 1;
  IF v_approved_until IS NOT NULL THEN
    v_used:=coalesce(v_order.edit_count,0);
    RETURN jsonb_build_object('status','approved','approved_until',v_approved_until,'requests_used',v_used,'requests_remaining',greatest(0,3-v_used));
  END IF;
  IF v_order.edit_paused_at IS NOT NULL THEN
    RETURN jsonb_build_object('status','editing','seconds_remaining',coalesce(v_order.edit_seconds_remaining,0));
  END IF;
  v_deadline:=coalesce(v_order.edit_deadline_at,v_order.created_at+interval '2 minutes');
  v_remaining:=greatest(0,ceil(extract(epoch FROM (v_deadline-now())))::integer);
  v_used:=coalesce(v_order.edit_count,0);
  IF v_remaining>0 THEN
    RETURN jsonb_build_object('status','within_window','edit_until',v_deadline,'seconds_remaining',v_remaining,'requests_used',v_used,'requests_remaining',greatest(0,3-v_used));
  END IF;
  IF v_used>=3 THEN
    RETURN jsonb_build_object('status','limit_reached','requests_used',v_used,'requests_remaining',0);
  END IF;
  INSERT INTO public.order_edit_requests(order_id,table_id,restaurant_id,status,requested_at)
  VALUES(p_order_id,p_table_id,v_order.restaurant_id,'pending',now())
  RETURNING id INTO v_pending;
  RETURN jsonb_build_object('status','pending','request_id',v_pending,'requests_used',v_used,'requests_remaining',greatest(0,3-v_used));
END;
$function$;

CREATE OR REPLACE FUNCTION public.resume_table_order_edit(p_order_id uuid, p_table_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_remaining integer;
BEGIN
  SELECT * INTO v_order FROM public.orders
  WHERE id=p_order_id AND table_id=p_table_id AND status NOT IN ('served','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found'; END IF;
  IF v_order.edit_paused_at IS NULL THEN
    RETURN jsonb_build_object('status','running');
  END IF;
  v_remaining:=greatest(0,least(120,coalesce(v_order.edit_seconds_remaining,0)));
  UPDATE public.orders
  SET edit_deadline_at=now()+make_interval(secs=>v_remaining),
      edit_paused_at=NULL,
      edit_seconds_remaining=NULL
  WHERE id=p_order_id;
  RETURN jsonb_build_object('status','resumed','seconds_remaining',v_remaining);
END;
$function$;
