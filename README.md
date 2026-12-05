# Retards ferroviaires en Suisse

Carte et historique des retards et suppressions de trains en Suisse, par gare et
par canton, calculés à partir des **Ist-Daten** (données réelles d'exploitation)
publiées par la [Plateforme open data pour la mobilité en Suisse](https://opentransportdata.swiss).

Le site est statique (dossier `docs/`). Les données (depuis le 01.01.2025) ne sont **pas**
dans le dépôt : une GitHub Action les télécharge, génère `data/` et `docs/data/`, et publie
le site sur GitHub Pages.

## Structure

```
pipeline/
  remotezip.py    lecture d'un membre d'un gros ZIP distant (requêtes HTTP Range)
  ingest.py       Ist-Daten mensuelles -> data/daily/AAAA-MM.csv (agrégats gare × jour)
                  et docs/data/lines/AAAA-MM/<ligne>.json (chaque train, retard par arrêt)
  stations.py     coordonnées (GTFS) + canton (data.sbb.ch) -> data/stations.csv
  build_site.py   data/ -> docs/data/*.json (format compact) + index des lignes
data/             (généré, ignoré par git)
  daily/          un CSV par mois : agrégats gare × jour (voir Indicateurs)
  stations.csv    bpuic,name,lat,lon,canton
docs/             le site, sans build (Leaflet 1.9.4 et Chart.js 4.4.1 via unpkg, avec SRI)
  data/           (généré, ignoré par git) JSON lus par le site
.cache/           (ignoré) un fichier par jour traité, pour reprendre sans retélécharger
.github/workflows/update.yml   téléchargement + génération + déploiement Pages
```

Aucune dépendance : Python 3.10+ (bibliothèque standard uniquement).

## Indicateurs

Par gare et par jour, pour les trains (`PRODUKT_ID = Zug`) aux gares suisses (UIC `85…`) :

| colonne  | signification |
|----------|---------------|
| planned  | arrêts prévus (les passages sans arrêt sont exclus) |
| canc     | arrêts supprimés (`FAELLT_AUS_TF`) |
| arr_n    | arrivées avec heure mesurée (`AN_PROGNOSE_STATUS = REAL`) |
| late3/6/15 | arrivées avec ≥ 3 / 6 / 15 min de retard |
| delay_s  | somme des retards positifs à l'arrivée (secondes) |
| stops_ic | arrêts prévus de trains IC, EC, ICE, TGV, RJX, EN, NJ |
| stops_ir | arrêts prévus de trains IR, IRE |

Le filtre « Gares » du site utilise `stops_ic` / `stops_ir` : une gare est « IR ou IC » si elle
reçoit en moyenne au moins 4 arrêts de ces catégories par jour sur la période.

### Suivi de ligne

`docs/data/lines/AAAA-MM/<ligne>.json` contient, pour chaque ligne (IC1, IR15, RE33…; S-Bahn
exclus), les horaires (« variantes ») et, pour chaque jour, le retard à chaque arrêt en minutes
(`null` = pas de mesure, `"x"` = supprimé). Le site permet de choisir une ligne — ou « toutes
les lignes » entre deux gares — puis un départ (heure prévue) et affiche la ponctualité jour
par jour sur la période. Taille : ~10 Mo par mois non compressé (~2 Mo transférés en gzip).

Train supprimé : le suivi compte le retard du voyageur qui prend le premier train direct partant
réellement à l'heure prévue ou après (toutes lignes) : arrivée réelle de ce train − arrivée prévue
du train supprimé. Ex. 8h00 supprimé, prochain à 8h30 à l'heure → +30 min. Ce retard entre dans
les pourcentages, la moyenne et la médiane du trajet. Si aucun train ne part dans les 2 h
(`MAX_WAIT` dans docs/app.js), la suppression compte comme interruption de ligne, hors retards. (Les statistiques par gare de la carte,
elles, comptent les suppressions à part.)

Le seuil de 3 min correspond à la définition de la ponctualité des CFF.
Limites : une suppression planifiée (travaux) n'est pas distinguée d'un incident ; les
trajets sans temps réel sont absents des Ist-Daten.

## Utilisation locale

```bash
python pipeline/ingest.py 2025-01 2025-02     # mois précis
python pipeline/ingest.py --latest --since 2025-01 --jobs 4   # tous les mois depuis 2025, 4 en parallèle
python pipeline/ingest.py --days 2026-11-23:2026-11-29          # quelques jours seulement
python pipeline/stations.py
python pipeline/build_site.py
python -m http.server -d docs 8000            # puis http://localhost:8000
```

Un mois représente ~1.3 Go compressé à lire ; les fichiers du ZIP sont lus en flux (rien
n'est téléchargé en entier). Chaque jour traité est gardé dans `.cache/` : une relance saute
les jours déjà faits et reconstruit `data/` et `docs/data/` en ~1–2 min.

## Publication sur GitHub

1. Créer le dépôt et pousser ce dossier (les données n'en font pas partie).
2. *Settings → Pages* : source **« GitHub Actions »**.
3. Le workflow `Données et site` tourne chaque lundi, à chaque push sur `main` touchant
   `docs/` ou `pipeline/`, et à la main (*Actions → Run workflow*). Il :
   - restaure le cache des jours déjà traités (*Actions cache*, ~1.5 Go),
   - télécharge les mois archivés manquants depuis janvier 2025 (4 en parallèle),
   - génère les gares et les données du site, puis déploie `docs/` sur Pages.
   Rien n'est commité. Premier passage sans cache : ~1 h ; ensuite quelques minutes.
   GitHub efface un cache inutilisé pendant 7 jours, d'où le passage hebdomadaire.

Taille du site déployé : ~270 Mo pour 23 mois (+~120 Mo par an) ; la limite de GitHub
Pages est de 1 Go.

## Bibliothèques

Aucun fichier tiers dans le dépôt : `docs/index.html` charge Leaflet 1.9.4 et Chart.js 4.4.1
depuis unpkg, en versions figées avec contrôle d'intégrité (`integrity="sha384-…"`). Pour changer
de version, mettre à jour l'URL et l'empreinte :

```bash
curl -sL https://unpkg.com/chart.js@X.Y.Z/dist/chart.umd.js | openssl dgst -sha384 -binary | base64
```

## Licence des données

Données : opentransportdata.swiss (conditions d'utilisation de la plateforme).
Fond de carte (sans clé API) : © swisstopo (carte nationale grise).
