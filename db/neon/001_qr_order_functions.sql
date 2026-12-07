-- Neon migration: QR order business logic
-- Auth-dependent functions are intentionally excluded and must be reimplemented behind authenticated API routes.
-- SECURITY DEFINER was changed to SECURITY INVOKER; these functions are only called by the trusted server API.

CREATE OR REPLACE FUNCTION public.apply_table_order_edit(p_order_id uuid, p_table_id uuid, p_changes jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public', 'pg_temp'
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
BEGIN
  IF jsonb_typeof(p_changes)<>'array' OR jsonb_array_length(p_changes)>50 OR jsonb_array_length(p_changes)=0 THEN
    RAISE EXCEPTION 'Invalid edit';
  END IF;

  SELECT * INTO v_order FROM public.orders
  WHERE id=p_order_id AND table_id=p_table_id AND status NOT IN ('served','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found'; END IF;
  IF v_order.accepted_at IS NULL THEN RAISE EXCEPTION 'Staff must accept the order before editing'; END IF;

  IF v_order.edit_paused_at IS NOT NULL AND coalesce(v_order.edit_seconds_remaining,0)>0 THEN
    -- The initial 2-minute window is paused while the customer edits.
    v_remaining:=greatest(0,least(120,coalesce(v_order.edit_seconds_remaining,0)));
  ELSE
    SELECT * INTO v_req FROM public.order_edit_requests
    WHERE order_id=p_order_id AND status='approved' AND approved_until>now()
    ORDER BY approved_at DESC LIMIT 1;
    IF NOT FOUND AND now()>v_order.accepted_at+interval '2 minutes' THEN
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
      edit_count=edit_count+1,
      accepted_at=CASE WHEN v_remaining IS NOT NULL THEN now()-make_interval(secs=>(120-v_remaining)) ELSE accepted_at END,
      edit_paused_at=NULL,
      edit_seconds_remaining=NULL
  WHERE id=p_order_id
  RETURNING edit_count INTO v_edit_count;

  RETURN jsonb_build_object('order_id',p_order_id,'total',v_total,'status','updated','edit_count',v_edit_count,
    'timer_mode',CASE WHEN v_remaining IS NOT NULL THEN 'resumed' ELSE 'running' END,
    'seconds_remaining',v_remaining);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.create_order(p_restaurant_id uuid, p_table_id uuid, p_customer_name text, p_customer_phone text, p_items jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public'
AS $function$
declare
  v_order_id uuid;
  v_item jsonb;
  v_menu_item public.menu_items%rowtype;
  v_qty integer;
  v_total numeric(10,2) := 0;
begin
  if coalesce(trim(p_customer_name),'') = '' then
    raise exception 'Customer name is required';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) = 0 or jsonb_array_length(p_items) > 50 then
    raise exception 'Invalid order items';
  end if;
  if not exists (
    select 1 from public.restaurant_tables t
    join public.restaurants r on r.id = t.restaurant_id
    where t.id = p_table_id and t.restaurant_id = p_restaurant_id
      and t.is_active = true and r.is_active = true
  ) then
    raise exception 'Invalid restaurant or table';
  end if;

  for v_item in select value from jsonb_array_elements(p_items) loop
    if coalesce(v_item->>'id','') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception 'Invalid menu item ID';
    end if;
    if coalesce(v_item->>'quantity','') !~ '^[0-9]+$' then
      raise exception 'Invalid quantity';
    end if;
    v_qty := (v_item->>'quantity')::integer;
    if v_qty < 1 or v_qty > 50 then raise exception 'Quantity must be between 1 and 50'; end if;
    select * into v_menu_item from public.menu_items
      where id = (v_item->>'id')::uuid
        and restaurant_id = p_restaurant_id and is_available = true;
    if not found then raise exception 'Menu item unavailable'; end if;
    v_total := v_total + (v_menu_item.price * v_qty);
  end loop;

  insert into public.orders(restaurant_id, table_id, customer_name, customer_phone, total, status, accepted_at)
  values(p_restaurant_id, p_table_id, trim(p_customer_name),
    nullif(trim(coalesce(p_customer_phone,'')),''), v_total, 'new', null)
  returning id into v_order_id;

  for v_item in select value from jsonb_array_elements(p_items) loop
    v_qty := (v_item->>'quantity')::integer;
    select * into v_menu_item from public.menu_items
      where id = (v_item->>'id')::uuid
        and restaurant_id = p_restaurant_id and is_available = true;
    insert into public.order_items(order_id, menu_item_id, item_name, quantity, unit_price)
    values(v_order_id, v_menu_item.id, v_menu_item.name, v_qty, v_menu_item.price);
  end loop;

  return v_order_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.create_order_with_payment(p_restaurant_id uuid, p_table_id uuid, p_customer_name text, p_customer_phone text, p_items jsonb, p_payment_method text DEFAULT 'cash'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public'
AS $function$ declare v_order_id uuid; v_method text; begin v_method:=lower(coalesce(p_payment_method,'cash')); if v_method not in ('cash','upi','qr') then raise exception 'Unsupported payment method'; end if; v_order_id:=public.create_order(p_restaurant_id,p_table_id,p_customer_name,p_customer_phone,p_items); update public.orders set payment_method=v_method,payment_status=case when v_method='cash' then 'cash_due' else 'pending' end where id=v_order_id and restaurant_id=p_restaurant_id; return v_order_id; end; $function$
;

CREATE OR REPLACE FUNCTION public.get_table_order_edit_status(p_order_id uuid, p_table_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public', 'pg_temp'
AS $function$ declare v_status text; begin if not exists(select 1 from public.orders where id=p_order_id and table_id=p_table_id) then raise exception 'Order/table mismatch'; end if; select status into v_status from public.order_edit_requests where order_id=p_order_id order by requested_at desc limit 1; return coalesce(v_status,'none'); end; $function$
;

CREATE OR REPLACE FUNCTION public.get_table_order_edit_summary(p_order_id uuid, p_table_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_request public.order_edit_requests%rowtype;
  v_used integer;
  v_staff public.staff_members%rowtype;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id=p_order_id AND table_id=p_table_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order/table mismatch'; END IF;

  SELECT count(*) INTO v_used FROM public.order_edit_requests WHERE order_id=p_order_id;
  SELECT * INTO v_request FROM public.order_edit_requests
  WHERE order_id=p_order_id ORDER BY requested_at DESC LIMIT 1;

  IF v_request.responded_by IS NOT NULL THEN
    SELECT * INTO v_staff FROM public.staff_members
    WHERE user_id=v_request.responded_by AND restaurant_id=v_order.restaurant_id LIMIT 1;
  END IF;

  RETURN jsonb_build_object(
    'requests_used',v_used,
    'requests_remaining',greatest(0,3-v_used),
    'last_status',coalesce(v_request.status,'none'),
    'approved_until',v_request.approved_until,
    'staff_title',v_staff.title,
    'staff_name',v_staff.display_name,
    'responded_by',v_request.responded_by
  );
END;
$function$
;

CREATE OR REPLACE FUNCTION public.pause_table_order_edit(p_order_id uuid, p_table_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_remaining integer;
  v_approved_until timestamptz;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id=p_order_id AND table_id=p_table_id AND status NOT IN ('served','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found'; END IF;
  IF v_order.accepted_at IS NULL THEN RAISE EXCEPTION 'Staff must accept the order before editing'; END IF;

  IF v_order.edit_paused_at IS NOT NULL THEN
    RETURN jsonb_build_object('status','paused','seconds_remaining',coalesce(v_order.edit_seconds_remaining,0));
  END IF;

  SELECT approved_until INTO v_approved_until
  FROM public.order_edit_requests
  WHERE order_id=p_order_id AND status='approved' AND approved_until>now()
  ORDER BY approved_at DESC LIMIT 1;

  -- Staff-granted windows keep running; only the initial acceptance window pauses while editing.
  IF v_approved_until IS NOT NULL THEN
    RETURN jsonb_build_object('status','running','approved_until',v_approved_until);
  END IF;

  v_remaining:=greatest(0,ceil(extract(epoch FROM (v_order.accepted_at+interval '2 minutes'-now())))::integer);
  IF v_remaining=0 THEN RAISE EXCEPTION 'Edit window ended. Request staff approval'; END IF;

  UPDATE public.orders SET edit_paused_at=now(),edit_seconds_remaining=v_remaining WHERE id=p_order_id;
  RETURN jsonb_build_object('status','paused','seconds_remaining',v_remaining);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.request_table_order_edit(p_order_id uuid, p_table_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_pending uuid;
  v_approved_until timestamptz;
  v_used integer;
  v_remaining integer;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id=p_order_id AND table_id=p_table_id AND status NOT IN ('served','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found'; END IF;
  IF v_order.accepted_at IS NULL THEN RAISE EXCEPTION 'Staff must accept the order before editing'; END IF;

  SELECT id INTO v_pending FROM public.order_edit_requests
  WHERE order_id=p_order_id AND status='pending'
  ORDER BY requested_at DESC LIMIT 1;
  IF v_pending IS NOT NULL THEN
    SELECT count(*) INTO v_used FROM public.order_edit_requests WHERE order_id=p_order_id;
    RETURN jsonb_build_object('status','pending','request_id',v_pending,'requests_used',v_used,'requests_remaining',greatest(0,3-v_used));
  END IF;

  SELECT approved_until INTO v_approved_until
  FROM public.order_edit_requests
  WHERE order_id=p_order_id AND status='approved' AND approved_until>now()
  ORDER BY approved_at DESC LIMIT 1;
  IF v_approved_until IS NOT NULL THEN
    SELECT count(*) INTO v_used FROM public.order_edit_requests WHERE order_id=p_order_id;
    RETURN jsonb_build_object('status','approved','approved_until',v_approved_until,'requests_used',v_used,'requests_remaining',greatest(0,3-v_used));
  END IF;

  IF v_order.edit_paused_at IS NOT NULL THEN
    RETURN jsonb_build_object('status','editing','seconds_remaining',coalesce(v_order.edit_seconds_remaining,0));
  END IF;

  v_remaining:=greatest(0,ceil(extract(epoch FROM (v_order.accepted_at+interval '2 minutes'-now())))::integer);
  IF v_remaining>0 THEN
    SELECT count(*) INTO v_used FROM public.order_edit_requests WHERE order_id=p_order_id;
    RETURN jsonb_build_object('status','within_window','edit_until',v_order.accepted_at+interval '2 minutes','seconds_remaining',v_remaining,'requests_used',v_used,'requests_remaining',greatest(0,3-v_used));
  END IF;

  SELECT count(*) INTO v_used FROM public.order_edit_requests WHERE order_id=p_order_id;
  IF v_used>=3 THEN
    RETURN jsonb_build_object('status','limit_reached','requests_used',v_used,'requests_remaining',0);
  END IF;

  INSERT INTO public.order_edit_requests(order_id,table_id,restaurant_id,status,requested_at)
  VALUES(p_order_id,p_table_id,v_order.restaurant_id,'pending',now())
  RETURNING id INTO v_pending;
  RETURN jsonb_build_object('status','pending','request_id',v_pending,'requests_used',v_used+1,'requests_remaining',greatest(0,2-v_used));
END;
$function$
;

CREATE OR REPLACE FUNCTION public.resume_table_order_edit(p_order_id uuid, p_table_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_order public.orders%rowtype;
  v_remaining integer;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id=p_order_id AND table_id=p_table_id AND status NOT IN ('served','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found'; END IF;
  IF v_order.edit_paused_at IS NULL THEN
    RETURN jsonb_build_object('status','running');
  END IF;

  v_remaining:=greatest(0,least(120,coalesce(v_order.edit_seconds_remaining,0)));
  UPDATE public.orders
  SET accepted_at=CASE WHEN v_remaining>0 THEN now()-make_interval(secs=>(120-v_remaining)) ELSE accepted_at END,
      edit_paused_at=NULL,edit_seconds_remaining=NULL
  WHERE id=p_order_id;
  RETURN jsonb_build_object('status','resumed','seconds_remaining',v_remaining);
END;
$function$
;
