-- Neon QR system migration 002: idempotent customer checkout
-- Safe to re-run. The unique partial index prevents duplicate orders on retries.

CREATE UNIQUE INDEX IF NOT EXISTS orders_client_request_id_uidx
  ON public.orders (client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.create_order_with_payment(
  p_restaurant_id uuid,
  p_table_id uuid,
  p_customer_name text,
  p_customer_phone text,
  p_items jsonb,
  p_payment_method text,
  p_request_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_order_id uuid;
  v_method text;
BEGIN
  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'Order request ID is required';
  END IF;

  SELECT id INTO v_order_id
  FROM public.orders
  WHERE client_request_id = p_request_id
  LIMIT 1;
  IF FOUND THEN RETURN v_order_id; END IF;

  v_method := lower(coalesce(p_payment_method, 'cash'));
  IF v_method NOT IN ('cash','upi','qr') THEN
    RAISE EXCEPTION 'Unsupported payment method';
  END IF;

  BEGIN
    v_order_id := public.create_order(
      p_restaurant_id, p_table_id, p_customer_name, p_customer_phone, p_items
    );
    UPDATE public.orders
    SET payment_method = v_method,
        payment_status = CASE WHEN v_method = 'cash' THEN 'cash_due' ELSE 'pending' END,
        client_request_id = p_request_id
    WHERE id = v_order_id AND restaurant_id = p_restaurant_id;
    RETURN v_order_id;
  EXCEPTION WHEN unique_violation THEN
    SELECT id INTO v_order_id
    FROM public.orders
    WHERE client_request_id = p_request_id
    LIMIT 1;
    IF FOUND THEN RETURN v_order_id; END IF;
    RAISE;
  END;
END;
$function$;
