# 🐞 Problèmes Connus — Buzz! Web World

Bugs et limitations techniques **constatés et non encore corrigés** dans le code actuel, avec leur impact visible pour l'hôte (`/host`) ou le joueur (`/controller`), un contournement éventuel et l'issue GitHub de suivi.

- **Ce document ≠ [`docs/EDGE_CASES.md`](EDGE_CASES.md)** : le registre des cas limites décrit les invariants techniques/mathématiques et leur statut de couverture de tests (`SCORE-*`, `LOCK-*`, `CONN-*`, `SEC-*`…). Ici, on consigne l'**impact visible en soirée** et la marche à suivre en attendant le correctif.
- **Entrée** : tout bug découvert lors d'un audit ou hors périmètre d'un ticket $\rightarrow$ création d'une issue GitHub (`/create-issue`) + ajout d'une ligne `KI-xx` ici.
- **Sortie** : dès que l'issue est corrigée et mergée, **retirer la ligne `KI-xx`** (l'historique Git fait foi) et promouvoir l'invariant correspondant en `✅` dans [`docs/EDGE_CASES.md`](EDGE_CASES.md).

---

## 📋 Registre Actif

| ID | Domaine | Symptôme visible | Contournement | Edge cases liés | Suivi |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **KI-08** | Choix du Perdant | Le pack affiché à côté de chaque manche (« La Mise — Anthologie Pop Culture ») est indicatif : les questions sont tirées de toute la Banque du Salon, pas du pack choisi. | Aucun (cosmétique). | `POOL-01` | Issue à créer |
| **KI-09** | Présentateur IA | Le présentateur peut citer un joueur **déconnecté** comme dernier du classement (« Même Alice n'a pas trouvé… »). | Aucun (texte uniquement). | `TTS-01` | Issue à créer |
| **KI-10** | Rive 2.5D | Aucun fichier `.riv` n'est livré (`public/rive/` absent) : la TV affiche les avatars et le présentateur 2.5D dessinés en Canvas (fallback `RIVE-02`), sans animations Rive. | Déposer `host_presenter.riv` et `avatar_master.riv` dans `apps/web/public/rive/`. | `RIVE-02` | Issue à créer |
| **KI-11** | La Bombe | La mèche secrète est mise en pause pendant les 1,5 s de révélation entre deux questions (elle ne brûle que pendant que le porteur peut répondre). | Aucun (choix de design, légèrement plus clément que la RFC). | `BOMB-02` | Issue à créer |

