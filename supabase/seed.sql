insert into public.corridors (id, name, description, sort_order) values
  ('kkh_south', 'KKH South', 'N-35 from the Islamabad/Hasan Abdal approach to Gilgit.', 1),
  ('kkh_north', 'KKH North', 'Gilgit through Hunza toward Sost and the Khunjerab Pass.', 2),
  ('skardu', 'Skardu', 'Jaglot–Skardu road corridor.', 3),
  ('ghizer', 'Ghizer', 'Gilgit west toward Ghizer and Gupis.', 4),
  ('nagar', 'Nagar', 'Gilgit–Nagar branch corridor.', 5)
on conflict (id) do nothing;

insert into public.segments (id, corridor_id, name, description, status, status_note) values
  ('isb_besham', 'kkh_south', 'Islamabad – Besham', 'N-35 lower stretch', 'OPEN', 'Illustrative demo status; verify locally before travel.'),
  ('besham_dasu', 'kkh_south', 'Besham – Pattan – Dasu', 'Kohistan bottleneck', 'OPEN', 'Illustrative demo status; verify locally before travel.'),
  ('dasu_gilgit', 'kkh_south', 'Dasu – Chilas – Gilgit', 'Upper Indus gorge', 'OPEN', 'Illustrative demo status; verify locally before travel.'),
  ('gilgit_khunjerab', 'kkh_north', 'Gilgit – Hunza – Sost', 'KKH north toward Khunjerab', 'OPEN', 'Illustrative demo status; verify locally before travel.'),
  ('jaglot_skardu', 'skardu', 'Jaglot – Skardu Road', 'Skardu corridor', 'OPEN', 'Illustrative demo status; verify locally before travel.'),
  ('gilgit_ghizer', 'ghizer', 'Gilgit – Ghizer Road', 'Western valley corridor', 'OPEN', 'Illustrative demo status; verify locally before travel.'),
  ('gilgit_nagar', 'nagar', 'Gilgit – Nagar Road', 'Nagar branch corridor', 'OPEN', 'Illustrative demo status; verify locally before travel.')
on conflict (id) do nothing;
