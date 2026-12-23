insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'encounter-images',
  'encounter-images',
  true,
  4194304,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do nothing;

-- Public URLs support guest and Cast views. Keep listing and overwrites disabled.
drop policy if exists encounter_images_dm_insert on storage.objects;
create policy encounter_images_dm_insert
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'encounter-images'
    and case
      when name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(jpg|png|webp|gif)$'
      then public.is_room_dm(split_part(name, '/', 1)::uuid)
      else false
    end
  );
