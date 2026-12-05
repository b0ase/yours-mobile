-- $SCAMMERS REGISTER: Royalty Tokens (Cartel Licence 2.1) and Qualifying Tokens (Holder Terms 7.1). DRAFT, NOT RUN.
-- RB approves before anything runs. It belongs in bit-sign's migrations (self-hosted Supabase on Hetzner), not here.
-- Design: docs/deals/ROYALTY-GRANT-TOOL.md (bwalletX).
--
-- - One row per locked outpoint, both kinds, so the 50,000,000 cap (Licence 2.2) is checked in one place.
-- - The cap is enforced by record_scammers_holding in the same transaction that records the outpoint, under an
--   advisory lock per connected group, so two grants can't race past it.
-- - Public keys, outpoints and hashes only. No private key, WIF or seed ever.
-- - Names are private (Holder Terms 7.5): RLS on, no policies, so only the service role reads or writes.

begin;

-- Connected persons (Licence 2.2): identity keys bCorp has grouped. A key with no row is its own group.
create table if not exists scammers_connected_persons (
    identity_key  text primary key check (identity_key ~ '^0[23][0-9a-f]{64}$'),
    group_id      text not null,
    noted_by      text not null,
    note          text,
    noted_at      timestamptz not null default now()
);
create index if not exists scammers_connected_persons_group on scammers_connected_persons(group_id);

create table if not exists scammers_register (
    id                      uuid primary key default gen_random_uuid(),
    kind                    text not null check (kind in ('royalty', 'qualifying')),
    outpoint                text not null unique check (outpoint ~ '^[0-9a-f]{64}\.[0-9]+$'),
    token_id                text not null default '1d468d38277e6a7a80cccdd8719b230b61a1370d3b61c2b2497fa06a7af7c479_0',
    tokens                  bigint not null check (tokens > 0),
    -- The instrument: the sealed Cartel Licence (royalty) or the signed Holder Terms (qualifying).
    doc_id                  text not null,
    doc_hash                text not null check (doc_hash ~ '^[0-9a-f]{64}$'),
    member_handle           text not null,
    member_name             text,                 -- private (Holder Terms 7.1/7.5)
    member_identity_key     text not null check (member_identity_key ~ '^0[23][0-9a-f]{64}$'),
    ref                     text not null unique, -- deal ref = BRC-42 keyID; unique so keys are never reused
    seq                     int not null check (seq between 1 and 9999),
    holder_lock_key         text not null check (holder_lock_key ~ '^0[23][0-9a-f]{64}$'),
    company_lock_key        text not null check (company_lock_key ~ '^0[23][0-9a-f]{64}$'),
    successor_lock_keys     text[] not null,
    successor_identity_keys text[] not null,
    beacon_key              text,
    test                    boolean not null default false,
    card                    jsonb,                -- the bcorp@-signed grant card, as sent
    granted_at              timestamptz not null default now(),
    recorded_by             text not null,
    -- Live until one of these is set. A void outpoint is never co-signed again (Holder Terms 7.3).
    voided_at               timestamptz,
    void_reason             text check (void_reason in ('reissued', 'rotated', 'returned', 'transmitted', 'error')),
    replaced_by             text references scammers_register(outpoint),
    returned_txid           text
);
create index if not exists scammers_register_member on scammers_register(member_identity_key) where voided_at is null;
create index if not exists scammers_register_doc on scammers_register(doc_id);

-- Append-only log of every register act.
create table if not exists scammers_register_events (
    id          bigserial primary key,
    outpoint    text not null,
    kind        text not null check (kind in ('recorded', 'voided', 'returned')),
    actor       text not null,
    payload     jsonb not null,
    created_at  timestamptz not null default now()
);
create or replace function scammers_register_events_no_change() returns trigger language plpgsql as $$
begin raise exception 'scammers_register_events is append-only'; end $$;
drop trigger if exists scammers_register_events_append_only on scammers_register_events;
create trigger scammers_register_events_append_only before update or delete on scammers_register_events
    for each row execute function scammers_register_events_no_change();

create or replace function scammers_group_of(p_key text) returns text language sql stable as $$
    select coalesce((select group_id from scammers_connected_persons where identity_key = p_key), p_key)
$$;

-- Live Royalty + Qualifying Tokens of a person's whole connected group.
create or replace function scammers_group_total(p_key text) returns bigint language sql stable as $$
    select coalesce(sum(r.tokens), 0)::bigint
      from scammers_register r
     where r.voided_at is null
       and scammers_group_of(r.member_identity_key) = scammers_group_of(p_key)
$$;

-- Record one locked outpoint. Refuses over the cap (Licence 2.2). A re-issue or rotation passes p_replaces: the old
-- row is voided in the same transaction, so the group total counts the tokens once.
create or replace function record_scammers_holding(p_row jsonb, p_actor text, p_replaces text default null,
                                                   p_replace_reason text default null)
returns uuid language plpgsql as $$
declare
    v_key    text := p_row->>'member_identity_key';
    v_tokens bigint := (p_row->>'tokens')::bigint;
    v_total  bigint;
    v_id     uuid;
begin
    perform pg_advisory_xact_lock(hashtext('scammers-cap:' || scammers_group_of(v_key)));
    if p_replaces is not null then
        update scammers_register
           set voided_at = now(), void_reason = coalesce(p_replace_reason, 'reissued')
         where outpoint = p_replaces and voided_at is null;
        if not found then raise exception 'outpoint % is not live', p_replaces; end if;
    end if;
    v_total := scammers_group_total(v_key);
    if v_total + v_tokens > 50000000 then
        raise exception 'cap: % + % would exceed 50,000,000 Royalty and Qualifying Tokens (Licence 2.2)', v_total, v_tokens;
    end if;
    insert into scammers_register (kind, outpoint, token_id, tokens, doc_id, doc_hash, member_handle, member_name,
                                   member_identity_key, ref, seq, holder_lock_key, company_lock_key,
                                   successor_lock_keys, successor_identity_keys, beacon_key, test, card, recorded_by)
    values (p_row->>'kind', p_row->>'outpoint',
            coalesce(p_row->>'token_id', '1d468d38277e6a7a80cccdd8719b230b61a1370d3b61c2b2497fa06a7af7c479_0'),
            v_tokens, p_row->>'licence_doc_id', p_row->>'licence_hash', p_row->>'member_handle',
            p_row->>'member_name', v_key, p_row->>'ref', (p_row->>'seq')::int, p_row->>'holder_lock_key',
            p_row->>'company_lock_key',
            array(select jsonb_array_elements_text(p_row->'successor_lock_keys')),
            array(select jsonb_array_elements_text(p_row->'successor_identity_keys')),
            p_row->>'beacon_key', coalesce((p_row->>'test')::boolean, false), p_row->'card', p_actor)
    returning id into v_id;
    if p_replaces is not null then
        update scammers_register set replaced_by = p_row->>'outpoint' where outpoint = p_replaces;
        insert into scammers_register_events (outpoint, kind, actor, payload)
        values (p_replaces, 'voided', p_actor,
                jsonb_build_object('reason', coalesce(p_replace_reason, 'reissued'), 'replaced_by', p_row->>'outpoint'));
    end if;
    insert into scammers_register_events (outpoint, kind, actor, payload)
    values (p_row->>'outpoint', 'recorded', p_actor, p_row - 'member_name');
    return v_id;
end $$;

-- Void (returned under Licence 4.2, or an error). Re-issue and rotation go through record_scammers_holding.
create or replace function void_scammers_holding(p_outpoint text, p_reason text, p_actor text,
                                                 p_returned_txid text default null)
returns void language plpgsql as $$
begin
    update scammers_register
       set voided_at = now(), void_reason = p_reason, returned_txid = p_returned_txid
     where outpoint = p_outpoint and voided_at is null;
    if not found then raise exception 'outpoint % is not live', p_outpoint; end if;
    insert into scammers_register_events (outpoint, kind, actor, payload)
    values (p_outpoint, case when p_reason = 'returned' then 'returned' else 'voided' end, p_actor,
            jsonb_build_object('reason', p_reason, 'returned_txid', p_returned_txid));
end $$;

alter table scammers_connected_persons enable row level security;
alter table scammers_register          enable row level security;
alter table scammers_register_events   enable row level security;
-- No policies: only the service role (bypasses RLS) reads or writes these tables.
revoke all on function record_scammers_holding(jsonb, text, text, text) from public, anon, authenticated;
revoke all on function void_scammers_holding(text, text, text, text) from public, anon, authenticated;

commit;
