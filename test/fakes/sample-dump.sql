--
-- PostgreSQL database dump
--
SET statement_timeout = 0;
CREATE TABLE public.orders (
    id integer NOT NULL,
    customer text,
    total numeric
);
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY "owners read" ON public.orders FOR SELECT TO app_user USING ((customer = CURRENT_USER));
COPY public.orders (id, customer, total) FROM stdin;
121	alice	10.00
122	bob	\N
123	carol\twith tab	99.50
\.

CREATE TABLE "My Schema"."Line ""Items""" (id integer);
COPY "My Schema"."Line ""Items""" (id) FROM stdin;
1
2
\.

COPY public.empty_table (id) FROM stdin;
\.

CREATE FUNCTION public.order_total(o integer) RETURNS numeric LANGUAGE sql AS $$ select 1 $$;
