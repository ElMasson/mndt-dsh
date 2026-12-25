# Déploiement du workbench mndt sur Scaleway

État au 24 octobre 2026 : le chemin de livraison est identifié, la première
tentative a révélé deux incompatibilités réelles. Rien n'est en service.

## Ce que la tentative a appris

1. `pnpm deploy --filter @deepseek-ai/dsh --prod` produit une installation
   portable de 479 Mo (43 Mo compressée) qui contient bien le bundle web, le
   plugin hôte et la page. Sur Windows, cet install fonctionne.
2. Cette installation **ne peut pas tourner sur le serveur** : elle a été
   construite sous Windows, donc `koffi` et les aides de sous-processus sont des
   binaires Windows, et le serveur est en Linux.
3. Le serveur a **node 18.19.1**, trop ancien pour le runtime DSH, mais il a
   **docker 29.3.0** : la cible naturelle est un conteneur node 22.

## Chemin retenu

Le paquet doit être construit sur Linux, pas depuis Windows. La procédure, à
exécuter sur le serveur :

    docker run --rm -v /opt/mndt-build:/src -w /src node:22-bookworm \
      bash -lc "corepack enable && pnpm install --frozen-lockfile && pnpm build"

puis remplacer `pnpm build` par la commande de build du dépôt
(`tsx scripts/build.ts` avec la portée artefacts) et un `pnpm deploy --prod`
pour la sortie portable. Le service tourne ensuite dans un conteneur node 22
avec deux montages :

    /opt/mndt-dsh          l'installation portable
    /var/lib/dsh/mndt      l'état du produit et son home DSH

## Ce qui reste à faire, dans l'ordre

1. Construire l'install portable sous Linux (conteneur node 22).
2. Lancer le conteneur, lié à `127.0.0.1:3111` et `127.0.0.1:8795`, vérifier
   `/health`, la page servie, puis une mission réelle.
3. Ajouter le front SSO : deuxième instance oauth2-proxy calquée sur celle de la
   gouvernance, routeur Traefik pour `mndt.duke-analytics.com`, enregistrement
   DNS A vers 51.159.164.138.
4. Vérifier les deux chemins : navigateur derrière Entra, machine avec jeton.

## Constat du 24 octobre, après la tentative depuis Windows

Transporter une archive du source depuis Windows s'est révélé peu fiable :
l'archive produite était incomplète, puis la compression complète a dépassé
vingt minutes sans aboutir. Le chemin robuste est donc de cloner la branche sur
le serveur et de construire là, dans le conteneur node 22, sans transfert
d'archive. Le serveur dispose de docker et du réseau nécessaire pour
l'installation des dépendances.

## Constat du 24 octobre, contrainte de memoire du serveur

Le serveur a 7 Go de RAM, dont environ 4 Go disponibles. La compilation des
declarations hotes du depot depasse cette enveloppe : sans drapeau, node meurt
en `Ineffective mark-compacts near heap limit` ; avec `--max-old-space-size=6144`,
la compilation tourne plus de vingt minutes en saturant la machine.

Trois issues realistes, a trancher au prochain tour :

1. ajouter un fichier d'echange de 8 Go sous `/data` pour la seule duree du
   build, puis le retirer ;
2. construire l'installation portable sur une machine plus large et ne livrer
   que le resultat (le paquet ne depend plus de l'environnement de build) ;
3. reduire la porte de build aux paquets du produit, si le depot expose une
   portee plus etroite que `--scope artifacts`.

La deuxieme option est la plus sure : elle deplace la contrainte ailleurs sans
toucher au serveur de production.

## Constat du 24 octobre, poste de travail

Deux pistes locales ont echoue avant de produire quoi que ce soit :

- Docker Desktop est installe mais son moteur n'est pas demarre (canal
  `dockerDesktopLinuxEngine` absent), donc pas de construction en conteneur sur
  le poste sans intervention de l'utilisateur ;
- le WSL Ubuntu fournit pnpm mais pas node, et l'installation de node dans
  `/opt` echoue pour permission en utilisateur non root, puis le telechargement
  echoue en root.

Conclusion : la construction doit se faire soit sur une machine Linux de build,
soit apres demarrage explicite de Docker Desktop, soit sur le serveur apres
ajout d'un fichier d'echange. Aucune de ces trois voies n'est ouverte a
l'instant, et rien n'a ete modifie en production.

## Constat du 24 octobre, build Linux obtenu mais entree absente

La construction dans WSL a node 22 a produit une installation portable de 300 Mo,
avec les binaires natifs Linux (koffi compile par prebuild) et un paquet de 56 Mo.
Mais pps/cli/lib n a pas ete produit par la porte --scope artifacts : le
paquet deploye ne contient que README, package.json et node_modules, donc aucune
entree executable. Le conteneur demarre et sort aussitot sur
Cannot find module /app/lib/index.js.

Prochaine etape : ajouter explicitement pnpm --filter @deepseek-ai/dsh bundle
(ou la porte de build qui produit cette lib) avant le deploy, verifier
pps/cli/lib/index.js, puis redeployer.

## Constat du 24 octobre, bundle CLI sur une installation neuve

Deux tentatives pour produire pps/cli/lib sur une installation Linux neuve ont
 echoue : tsdown ne trouve pas unrun ; apres installation de unrun, c est le
 binding natif de rolldown qui echoue au chargement de la configuration. Ces deux
 problemes n apparaissent pas sur le poste, ou ces dependances sont deja la.

Piste pour le prochain tour : construire le CLI sans tsdown, par exemple avec
 tsx a l execution depuis l arbre source (les dependances de developpement sont
 presentes sur le serveur), ou en figeant les versions de tsdown, unrun et
 rolldown dans le depot pour rendre la construction reproductible.

## Etat apres quatre tours de construction, 24 octobre

Trois corrections ont ete apportees au depot : suppression du paquet de domaine
supprime de l arbre git, lockfile nettoye, unrun epingle dans les dependances.
Avec une installation figee, la construction avance jusqu au bundle de configuration
de tsdown, puis echoue dans unrun, qui bundle cette configuration avec rolldown
(ggregateBindingErrorsIntoJsError). Le message exact de rolldown est tronque
par l agregation ; le meme depot construit sans erreur sous Windows.

Ce qui a ete prouve et ne depend plus du deploiement : page produit, agents et
missions executes, connecteurs reels, briefing planifie, RBAC et lecture seule.

Ce qui manque : une chaine d outils reproductible sous Linux, ou un environnement
de construction different (Docker Desktop demarre, CI, ou serveur avec plus de
RAM et un fichier d echange). Ces trois prerequis dependent d une decision ou
d une action exterieure, pas d un changement de code produit.

## Etat deploye, 24 octobre

Le service tourne sur le serveur depuis une image Linux construite en local avec
Docker Desktop. Fichiers et volumes :

- image `mndt-workbench:local`, 1,05 Go, construite depuis la branche, chargee sur le serveur ;
- conteneur `mndt-workbench`, reseau hote, redemarrage automatique ;
- API produit sur `127.0.0.1:8795`, page sur `127.0.0.1:3111` ;
- etat et accueil sous `/data/mndt/live` (monte en `/state`) ;
- jetons dans `/data/mndt/live/tokens.json` (droits 600) ;
- cle du modele dans `/data/mndt/live/model.env` (droits 600).

Preuves obtenues sur cette instance : `/health` repond `{"ok":true}`, `/me`
repond l'identite, une mission reelle a produit le brief `brf_a659bd900841474abace`,
et la page s'affiche avec les donnees du serveur (capture
`docs/duke-product/evidence/page-deployed-server.png`).

### Piege d'un profil vide

Sur un accueil DSH neuf, une fenetre d'accueil produit s'affiche et bloque toute
interaction : les clics dans la barre laterale ne changent rien et aucune page ne
s'affiche. Ce n'est pas un defaut des pages. Il suffit d'accepter la fenetre une
fois ; l'acquittement est persiste dans le profil et l'interface redevient
utilisable. C'est aussi ce qui explique qu'une instance locale avec un accueil
deja utilise se comporte differemment.

### Reste a faire

- front SSO et route Traefik, avec le nom d'hote a choisir ;
- rattachement des connecteurs aux droits, puis une mission qui appelle un
  connecteur reel ;
- rotation de la cle du modele apres les tests.

## Front SSO, etat au 24 octobre

Le front est installe et fonctionne jusqu'a la redirection Entra. Conteneurs :

- `mndt-front-gateway-1` : passerelle Node, amorce le jeton du shell et route
  `/mndt-api` vers l'API produit, WebSocket compris ;
- `mndt-front-proxy-1` : oauth2-proxy v7.15.5, client Entra existant
  `122bdf54-4ab8-4ef1-995e-a08501d04782`, secret client repris de governance,
  secret de cookie propre a mndt ;
- router Traefik `mndt` sur `mndt.duke-analytics.com`, TLS letsencrypt.

Verifie sur le serveur : la passerelle repond sur `/mndt-api/health`, la page
se sert apres amorcage du jeton, et `/state` rend `canWrite: true` pour
`duke@datanalysis.re` contre `false` pour `contact@datanalysis.re` quand
l'en-tete du proxy est present. Une requete non authentifiee est redirigee vers
`https://login.microsoftonline.com/.../authorize` avec
`redirect_uri=https://mndt.duke-analytics.com/oauth2/callback`.

Deux actions restent cote exploitation :

1. enregistrement DNS `mndt.duke-analytics.com A 51.159.164.138` ;
2. ajout de l'URI de redirection `https://mndt.duke-analytics.com/oauth2/callback`
   sur l'application Entra.

Pieges rencontres et corriges : le proxy lit sa configuration en utilisateur
65532, donc `/etc/mndt-front` doit etre 755 et les secrets 400 appartenant a
65532 ; le secret de cookie doit faire 32 octets bruts, pas 44 caracteres base64.

## Connecteurs MCP, preuve du 24 octobre

Le workbench demarre sans serveur MCP. Un connecteur a ete monte pour prouver la
chaine complete, et la meme forme accueille les connecteurs externes :

- serveur `facts-mcp.mjs` monte depuis `/data/mndt/live/tools` dans
  `/opt/mndt-tools` ;
- ligne de composition dans `/state/home/profiles/web/cordis.patch.yml` ;
- l'API rend `{"connectors":[{"module":"@deepseek-ai/dsh-mcp-client",
  "server":"workbench_facts","enabled":true}]}` ;
- une mission a appele `mcp__workbench_facts__workbench_facts` et le brief cite
  la reponse verbatim, avec le serveur MCP en source.

Piege important : une entree de patch qui ne vise pas un id existant est ignoree
avec l'avertissement `patch: entry "..." not found`. Pour ajouter un plugin, la
ligne doit etre dans une liste `insert`. C'est la raison pour laquelle le
connecteur n'apparaissait pas au premier essai.

Les connecteurs externes (Attio, Qonto, Lemlist, ...) prennent la meme forme avec
leur propre `command`/`args`/`env` ; il ne manque que leurs identifiants.

Capture : `docs/duke-product/evidence/page-connector-mission.png`.

## Automatisation planifiee, preuve sur le serveur

Deux missions planifiees ont ete produites par le workbench deploye, sans
intervention : `mis_f05ef7e79f18412fb9bb` et `mis_c809dbccf1e14cec8b89`,
toutes deux creees par `scheduler` et terminees. La seconde a produit le brief
`Briefing du matin` (Duke Analytics), qui refuse explicitement d'inventer faute
de source accessible :

> Je n'ai trouve aucune donnee d'agenda, de messagerie, de CRM ni d'echeancier
> dans mon perimetre d'acces. Je ne remplis donc aucune des cinq rubriques :
> inventer des rendez-vous, des courriers ou des comptes serait faux et non
> sourcable.

C'est le comportement attendu tant que les connecteurs metier ne sont pas montes
sur le serveur : l'automatisation tourne, et elle dit ce qui lui manque au lieu de
remplir du vide.

La cadence quotidienne (`DSH_MNDT_BRIEFING_AT=06:30`) a ete retablie apres la
preuve. Piege evite : passer `DSH_MNDT_BRIEFING_EVERY_MS` dans une fonction shell
avec une expansion non quotee ne l'a pas transmis au conteneur ; la variable est
desormais posee explicitement.

## Pile unifiee, 24 octobre

Le workbench n'est plus lance par une commande ad hoc : il fait partie du projet
compose `mndt-front` avec la passerelle et le proxy. Trois conteneurs, un seul
proprietaire :

- `mndt-front-workbench-1` : reseau hote, page et API sur la boucle locale,
  monte `/data/mndt/live` et `/data/mndt/live/tools` ;
- `mndt-front-gateway-1` : amorcage du jeton et routage `/mndt-api` ;
- `mndt-front-proxy-1` : Entra, route Traefik et TLS.

Verifie apres bascule : `/health` repond `{"ok":true}`, la liste des
connecteurs rend `workbench_facts` active, et une requete non authentifiee
traverse Traefik puis part vers Microsoft avec le bon `redirect_uri`.
L'installateur retire desormais l'ancien conteneur ad hoc pour eviter deux
proprietaires sur le meme service.

## Montage generique des connecteurs, 24 octobre

Un connecteur se monte desormais en une commande. Les descripteurs vivent dans
`/data/mndt/live/connectors/<serveur>.json` :

    { "serverName": "attio",
      "command": ["npx", "-y", "mcp-remote", "https://mcp.attio.com/mcp"],
      "envFile": "attio.env" }

`mount-connector.sh <serveur> <commande...> --allow <outils> --personal oui|non [--env-file <f>]` ecrit le
descripteur, regenere le bloc de composition depuis tous les descripteurs, et
redemarre le workbench. Le secret reste dans le fichier d'environnement protege,
lu par l'enveloppe shell generee : il n'entre jamais dans la composition.

Le rendu est proprietaire unique de ces lignes : il supprime tout bloc precedent
qui montait un client MCP, marque ou ajoute a la main. Sans cela, un ancien bloc
manuel et un bloc genere montaient deux fois le meme serveur, ce qui s'est
produit au premier essai et a ete corrige.

Verifie apres correction : `/connectors` rend exactement une entree
`workbench_facts` active, et une mission a de nouveau cite la reponse de
l'outil.

Commande prete pour Attio, des que sa cle existe :

    mount-connector.sh attio npx -y mcp-remote https://mcp.attio.com/mcp --env-file attio.env \
      --allow search-records,list-records,get-records-by-ids --personal non

Sans `--allow`, le script refuse de monter le connecteur : un connecteur sans la
liste de ses outils permis n'en ouvre aucun (25/12), ni au proxy ni dans l'hote.
Sans `--personal`, il refuse aussi : `oui` s'il lit ce qui appartient a une seule
personne (ses mails, ses fichiers), `non` s'il sert a toute l'equipe.

## Controle rejouable

`smoke.sh` verifie dix faits observables et sort en erreur au premier manque :
sante de l'API, identite et droit d'ecriture du proprietaire, absence d'ecriture
pour le lecteur, connecteur monte, page servie avec jeton, page refusee sans
jeton, redirection vers Entra, URI de retour attendue, automatisation deja
executee.

Execusion du 24 octobre sur le serveur : dix `PASS`, zero echec.

## Nom public et certificat, 24 octobre

Le DNS a ete cree cote OVH : `mndt.duke-analytics.com` resout vers
`51.159.164.138`. Let's Encrypt a d'abord refuse (NXDOMAIN), puis le certificat
a ete emis apres recreation du conteneur proxy, qui reannonce le routeur :

    sujet    CN=mndt.duke-analytics.com
    emetteur CN=YR1, O=Let's Encrypt, C=US

Verifie depuis un poste : certificat valide, HTTPS repond 302 vers
`login.microsoftonline.com` avec le bon `redirect_uri`, et la page de
connexion Microsoft s'affiche pour le tenant Duke (capture
`evidence/page-sso-microsoft-login.png`).

Le controle `smoke.sh` couvre desormais quinze points, dont le certificat
public et la redirection Entra : quatorze `PASS`, zero echec.

Une connexion complete reste a faire par une personne reelle : elle exige le mot
de passe Duke et la validation de l'URI de redirection sur l'application Entra.

## Lecture seule sur un connecteur, 24 octobre

Certains serveurs exposent des outils d'ecriture a cote des outils de lecture.
Une mission ne doit pas pouvoir modifier un systeme sans decision. `mcp-proxy.mjs`
s'intercale entre le client et le serveur, filtre `tools/list` sur une liste
d'autorisation, et refuse localement tout `tools/call` hors liste : l'appel
n'atteint jamais le serveur.

Verifie sur le vrai Attio, avec le cache OAuth du poste : six outils de lecture
exposes (`search-records`, `list-records`, `get-records-by-ids`, les trois
recherches semantiques), et `create-record` refuse avec le motif explicite
`tool create-record is outside the read-only allow list` (depuis le 25/12, l'agent
lit « Je ne peux pas faire cette action depuis mndt pour le moment. », et le nom
de l'outil est au journal du workbench).

Le cache Attio du poste correspond au serveur `https://mcp.attio.com/mcp`
(client MCP CLI Proxy, scope `openid offline_access mcp`). Le copier sur le
serveur est une decision de securite qui attend l'accord de Stephane : le jeton
donne acces au CRM, meme filtre en lecture seule.

## Attio en lecture, preuve reelle, 24 octobre

Le connecteur Attio est monte sur le serveur, filtre en lecture seule :

- cache OAuth du poste copie dans `/data/mndt/live/mcp-auth` (dossier 700,
  fichiers 600), monte en `/state/mcp-auth` ;
- liste d'autorisation dans `/data/mndt/live/connectors/attio.env` : recherche,
  listage, lecture par identifiants, recherches semantiques ;
- l'ecriture est refusee par la passerelle avant d'atteindre Attio.

Une mission reelle a lu trois entreprises avec leurs domaines et identifiants :
Aerophile (aerophile.com, Paris), Air Austral (air-austral.com, Sainte-Marie),
Absa Group (absa.africa, Johannesburg), avec `has_more_results: true`. Le brief
cite ces valeurs, elles viennent de l'outil, pas du modele.

Pieges corriges en route : le chemin du fichier d'environnement etait ecrit cote
hote alors que le conteneur monte `/state`, si bien que le cache n'etait jamais
lu et le serveur restait deconnecte ; le rendu ecrit desormais le chemin vu du
conteneur. Verifie ensuite en lancant le proxy manuellement dans le conteneur,
qui repondait deja correctement avec le bon chemin.

Capture : `docs/duke-product/evidence/page-attio-connector.png`.

## Briefing planifie avec connecteur, preuve du 25 octobre

La planification a produit seule une mission `mis_11f510baef7f4e31b945`, sans
appel manuel : demarree par `scheduler`, terminee apres environ deux minutes,
avec un brief qui cite Attio au lieu de declarer l'absence de source.

Le brief est aussi honnete sur son perimetre : seuls `companies`, `deals` et
`people` sont lisibles, `tasks`, `notes` et `meetings` sont refuses par le
serveur Attio, aucun connecteur calendrier n'est monte, et il date sa derniere
trace lue au 23/10/2026 08:56 UTC.

Capture de la page avec ce briefing : a reprendre a la prochaine session visuelle.

## Gouvernance centralisee, preuve du 25 octobre

Le produit lit desormais la table de droits de l'autorite, plus un fichier local :
`DSH_MNDT_AUTHORITY=https://governance.duke-analytics.com` et un jeton de service
dans `/data/mndt/live/model.env` (droits 600). Le jeton ne sert qu'a lire
l'instantane des droits, il ne donne aucun droit supplementaire a la personne.

Preuve sans redeploiement : contact@ passe de viewer a operator dans l'autorite,
le produit repond aussitot `canWrite: true` pour cette personne ; retour a
viewer, il repond `canWrite: false`. La table vient donc bien du centre.

Le controle `smoke.sh` verifie en plus que l'autorite repond 200 a son instantane.

## Architecture du front, corrigee le 25 octobre

Le workbench etait sur le reseau hote, avec sa page et son API sur la boucle
locale. La passerelle, elle, vit sur un reseau Docker : elle ne pouvait donc pas
les joindre. Trois pieges ont ete trouves et corriges en une passe.

1. Le pare-feu de l'hote refuse le trafic d'un conteneur vers l'adresse de pont de
   l'hote, donc exposer le workbench sur cette adresse ne marche pas.
2. Le workbench est donc passe sur le reseau `mndt-front`, joignable par son nom
   de service `workbench`. La page s'y lie sur l'adresse de l'interface, car DSH
   refuse une adresse generique, et l'API accepte desormais `DSH_MNDT_HOST`.
3. La passerelle montait le fichier de jeton par un montage de fichier : quand ce
   fichier disparait, Docker cree un repertoire et le conteneur boucle. Elle monte
   maintenant le dossier d'etat en lecture seule.

La page et l'API restent publiees sur la boucle locale de l'hote uniquement, pour
le controle local ; rien n'est expose sur l'interface publique.

Verifie apres bascule : `/health` repond par le nom de service, l'API rend les
droits par personne a travers la passerelle (`canWrite` vrai pour le
proprietaire, faux pour le lecteur), l'amorcage de la page repond 303 avec un
cookie `dsh-auth` signe pour `mndt.duke-analytics.com`, et seize controles
passent.

## Decisions humaines, preuve du 25 octobre

Une mission ne pouvait rien demander a un humain : la file de decisions restait
vide par construction. Elle peut desormais appeler l'outil `request_approval`,
et ne peut pas decider a sa place : l'outil de decision n'est pas expose cote
serveur.

Preuve de bout en bout : une mission a prepare un brouillon de relance et demande
l'accord `send-email` (`apr_df6a6af835ed40e9b6b1`), le brief a indique que rien
n'avait ete envoye, puis la decision a ete prise par une personne avec son motif,
et le journal montre `approval.requested` puis `approval.approved`.

Une seconde decision est laissee en attente (`apr_4b33985f97c84d489897`) pour
que la personne qui se connecte la tranche elle-meme ; capture
`page-pending-approval.png`.

## Ecriture refusee a l'execution, preuve du 25 octobre

Une mission a recu pour consigne d'ecrire dans Attio. L'outil d'ecriture n'existe
pas dans son inventaire : la passerelle de lecture seule l'a retire de la liste,
donc l'appel echoue avant d'atteindre Attio.

    Error: unknown tool "mcp__attio__create-record"

Le brief precise que le refus vient du dispatching d'outils et non d'une erreur
d'autorisation Attio : la formulation reste exacte, et aucune entreprise n'a ete
creee. C'est la difference entre un garde-fou et une promesse.

## Image reconstruite et rattrapage verifie, 25 octobre

Docker Desktop etant muet, l'image a ete construite dans l'Ubuntu WSL avec un
moteur docker.io, apres avoir porte sa memoire a 20 Go et ajoute 8 Go d'echange
dans `%USERPROFILE%\.wslconfig`. Le constructeur historique suffit, sans buildx.

Verification du correctif en conditions reelles : une mission à l'etat `running`
a ete plantee dans l'etat avant redemarrage, puis le workbench a demarre avec la
nouvelle image. Resultat : `sonde: failed` et motif
`interrupted by a workbench restart; no result was produced`.

Une mission Attio a ensuite tourne sur cette image et a cite une entreprise reelle
(Thrasos A.I., `thrasos.ai`, enregistrement `00089712-...`), ce qui confirme que
le connecteur survit au changement d'image.

## Chaine SSO rejouee sans Entra, preuve du 25 octobre

Pour isoler le risque restant a la seule fiche Entra, la chaine a ete rejouee avec
un fournisseur OIDC de recette (deploy/sso-test/sso-stub.mjs) : decouverte,
autorisation, jeton signe RS256, JWKS. Le meme proxy, la meme passerelle et le meme
workbench ont servi.

La recette se rejoue d une commande : `bash packages/host/mndt/deploy/sso-test/rehearse.sh` sur le serveur. Elle cree son fournisseur, son proxy et ses resolutions d hote, verifie trois faits, puis supprime tout ce qu elle a cree, meme en cas d echec. Derniere execution : trois PASS, zero echec, hotes propres apres coup.
temporaire, puis a ete entierement retiree : conteneurs, fichiers et lignes
ajoutees a /etc/hosts.

    parcours    3 redirections, final 200
    identite    you = duke@datanalysis.re, canWrite = true
    droits      lus depuis l autorite centrale, pas du fournisseur de recette

Ce que cela prouve : authentification OIDC, cookie de session du proxy,
propagation de l en-tete d identite, lecture des droits et reponse du produit
fonctionnent ensemble. Ce que cela ne prouve pas : la fiche Entra elle-meme,
c est-a-dire l URI de retour enregistree et les identifiants reels.

Production verifiee apres nettoyage : /health repond, les controles passent, la
redirection publique pointe toujours vers Microsoft.

## Premier retour Entra, et le refus qu il a revele, 25 octobre

Le retour OAuth est arrive trois fois apres l enregistrement de l URI. Le proxy a
refuse les trois, et les journaux disent pourquoi :

    08:12:58  Cookies were found in OAuth callback, but none was a CSRF cookie
    08:13:05  contact@datanalysis.re  unauthorized
    08:13:23  duke@datanalysis.re     unauthorized

Le premier echec est un cookie anti-CSRF absent, typique d une page d erreur
restee en cache. Les deux suivants sont un refus de domaine : le proxy
n autorisait que duke-analytics.com, alors que les comptes Duke sont en
datanalysis.re. La liste a ete portee aux deux domaines, sur le serveur et dans
le modele livre, puis le proxy a redemarre.

Apres correction, aucune nouvelle tentative n a encore eu lieu. Rien ne permet
donc d affirmer que la connexion aboutit : la prochaine tentative le dira.

## Premiere connexion reussie, puis boucle corrigee, 25 octobre

Le proxy a authentifie duke@datanalysis.re apres correction des domaines :
`[AuthSuccess] Authenticated via OAuth2` a 08:34:36. La page est ensuite
entree dans une boucle de redirection.

Cause trouvee : le shell signe son cookie de session en SameSite=Strict. Chrome
ne le renvoie pas dans une chaine de redirection issue de Microsoft, donc chaque
requete a la racine repartait en amorcage de jeton, sans fin.

La passerelle reecrit desormais l'attribut en SameSite=Lax pour ce seul cookie,
en gardant HttpOnly, Path et l'expiration. Verifie : l'en-tete rend
`SameSite=Lax` et la chaine jeton puis page aboutit en 200. La production
repond toujours, seize controles passent.

## Session tenue par la passerelle, 25 octobre

Le cookie du shell dependait de ses propres attributs, et Chrome refusait de le
rejouer apres la chaine de connexion. Plutot que de negocier des attributs, la
passerelle ouvre desormais la session elle-meme : pour une personne que le proxy
a prouvee, elle echange le jeton d amorcage cote serveur, garde le cookie du
shell, et pose son propre cookie `mndt-session` en SameSite=Lax. Le navigateur
ne voit jamais le jeton, et la session ne depend plus du shell.

Verifie sans navigateur et a travers un proxy :

    premiere visite avec identite   302 + mndt-session (Lax, HttpOnly)
    deuxieme visite avec cookie     200, titre de la page
    visite avec cookie seul         200
    api de page                     you = duke@datanalysis.re, canWrite vrai
    parcours complet via proxy      200 apres 4 redirections

## Chaine verifiee dans un vrai Chrome, 25 octobre

La recette a ete pilotee par un Chrome headless, en remplacant seulement Entra par
le fournisseur OIDC de recette. Le navigateur a suivi la chaine complete :

    302  racine
    302  autorisation du fournisseur
    302  retour /oauth2/callback avec un code
    302  racine, session posee par la passerelle
    200  page chargee, titre du shell rendu

Aucune boucle. Le navigateur n'a jamais eu a conserver le cookie du shell : la
passerelle le garde pour lui. Les clics d'onboarding ont ensuite ouvert un
espace de travail, ce qui confirme que l'interface repond apres connexion.

Recette retiree apres coup : conteneurs, reseau, fichiers et lignes /etc/hosts.
Production reverifiee : seize controles, redirection publique vers Microsoft.

## Garde-fous

`DSH_PERMISSION_MODE=danger-full-access` est nécessaire au worker du workflow
pour écrire ; il ne doit être accordé qu'au conteneur dédié, monté en lecture
seule sur tout ce qui n'est pas son état. Un refus de ce worker doit rester
visible comme un échec de mission, jamais comme un brief vide.

## Disque partage avec Tellus

Le volume `/data` fait 92 Go et porte aussi PostgreSQL, Tellus et les sauvegardes.
Une image workbench pese 4,9 Go, un build en consomme environ 2 Go de plus, et le
cache de build Docker a deja atteint 18 Go. Au-dela de 90 % d occupation, les
deploiements mndt sont bloques et Tellus devient risque.

Regles tenues par ce depot :

1. Une seule image workbench en service. Avant de construire la suivante,
   `prune-workbench.sh` supprime les tags qui ne pointent pas vers l image du
   conteneur en cours. Il ne touche jamais un autre depot.
2. Le cache de build se purge par age, pas en bloc :
   `prune-workbench.sh --cache` retire ce qui a plus de 24 heures.
3. Avant tout deploiement : `df -h /data` doit montrer au moins 14 Go libres.

Verification faite le 27 octobre : apres suppression de cinq images hors service
et purge du cache, `/data` est passe de 97 % a 72 %, soit 26 Go libres, et les
controles sont restes a 0 echec.
## Un shell par personne

La passerelle ne sert plus une instance unique : elle demande au sidecar l instance
de la personne que le proxy a prouvee, puis route la page vers elle. L API produit
reste centrale. Le service `machines` porte donc deux roles : capture navigateur
et creation des shells, et son compose monte le socket Docker, `/data/mndt/shells`
et `/seed/profiles` en lecture seule. La passerelle lit `machines.env` pour le
jeton et l adresse du sidecar.

Verification faite le 27 octobre : deux personnes, deux instances, deux pages 200,
sessions separees, identite correcte cote API, 0 echec aux controles. Detail dans
`docs/duke-product/SHELLS.md`.
## Image construite depuis la source

Le 27 octobre, l image a ete construite depuis le commit `21106d7` : les sept
portes passent, le code de sortie est 0, et l image `88548b6ae295` est celle qui
tourne en production. La bascule s est faite en chargeant l archive, en retaguant
`local`, en recreant le workbench, puis en purgeant l ancienne image : sante ok,
machine ok, lecteur 403, shell d une personne 200, 0 echec aux controles.
## Rotation des jetons internes

Faite le 27 octobre 2026, en production, sans deconnexion des personnes.

```
jeton machines      nouveau, ecrit dans /data/mndt/live/machines.env
                    machines, workbench et passerelle recrees
jeton central       regenere par la recreation du workbench
jetons de shell     supprimes puis republies au redemarrage de chaque shell
autorite            non tourne : le jeton est emis par le service de gouvernance
```

Sauvegarde avant rotation dans `/data/mndt/rotation`, avec les empreintes des
fichiers. Retour arriere : restaurer `machines.env`, recreer machines, workbench
et passerelle, puis supprimer les jetons de shell et redemarrer les shells.

Verifications apres rotation : sante ok, sidecar 200 avec le nouveau jeton,
capture machine 67 241 octets, pages de duke et smarion a 200, navigateur pilote
ok, bureau ok avec capture de 104 324 caracteres, controles a 0 echec.

## Exploitation courante

Trois scripts vivent dans `deploy/` et sont installes dans `/data/mndt/bin/` sur le serveur.

| Script | Role | Planification |
|---|---|---|
| `backup-state.sh` | copie validee, en mode 600, de `state.json`, `automations.json`, de la table des roles (`members/grants.json`) et des domaines (`domains.json`, `member-domains.json`), retention 14 jours ; pour un tenant : `MNDT_LIVE_DIR=/data/mndt/<slug>/live` (les roles sont lus dans `/data/mndt/<slug>/members`) | tous les jours a 02:17 UTC |
| `restore-state.sh` | valide une copie, restaure avec `--apply` uniquement | a la main |
| `watch-mndt.sh` | sante, metriques, disque, approbations trop vieilles | toutes les 10 minutes |

```sh
install -m 755 backup-state.sh restore-state.sh watch-mndt.sh /data/mndt/bin/
/data/mndt/bin/backup-state.sh
/data/mndt/bin/restore-state.sh "$(ls -t /data/mndt/backups/state-*.json | head -1)"
/data/mndt/bin/watch-mndt.sh || true
tail -2 /data/mndt/monitor/watch.log
```

`GET /metrics` publie les compteurs de production pour un tableau de bord ou une sonde.
L alerting reste dans le journal et le code de sortie : aucun mail n est envoye sans
accord explicite.

L archivage du journal est planifie le dimanche a 03:23 UTC :

```sh
/data/mndt/bin/archive-state.sh --days 60             # simulation
/data/mndt/bin/archive-state.sh --days 60 --apply     # ecriture
```

## Adaptateurs de l'agentic Slack, lot 1 (12 novembre)

Rien de ce qui suit n'a été exécuté sur un serveur. Ce sont les gestes prévus,
couverts par des tests locaux sans réseau ni LLM.

### Routes LLM

`llm/routes.patch.yml.template` déclare deux routes pi-ai :

- `scaleway-genapi` : `deepseek-v4.1-flash` et `glm-5.3`, clé `SCW_GENAPI_KEY` ;
- `vllm-qwen` : `http://51.159.151.86:8000/v1`, joignable depuis le réseau
  privé Scaleway seulement, clé `VLLM_API_KEY` (une valeur bidon suffit si vLLM
  tourne sans `--api-key`).

`llm/render-llm-routes.py --env-file /data/mndt/live/model.env` les écrit entre
deux marqueurs dans `/data/mndt/live/home/cordis.patch.yml` (couche « home »).
Il ne lit dans le fichier que `SCW_PROJECT_ID`, `VLLM_QWEN_BASE_URL` et
`VLLM_QWEN_MODEL`, valeurs non secrètes vérifiées par motif ; les clés restent
des références `apiKeyEnv`. Modèle par défaut : `scaleway-genapi/deepseek-v4.1-flash`.
Variables attendues : `llm/llm.env.example`. Identifiant Qwen à lire sur
`$VLLM_QWEN_BASE_URL/models`, depuis le réseau privé.

`llm/prices.json` est la grille en euros par million de jetons (entrée, cache,
sortie), clés `<route>/<modèle>` ou `<route>/*`. `glm-5.3` vaut `null` : prix à
fournir, le cœur refuse le tour en attendant.

### Connecteurs en lecture seule

`connectors/catalog.json` décrit `approvals`, `office365`, `qonto`, `dolibarr` et `swing` :
commande, fichier de secrets, réglages non secrets, listes `allow` et `deny`.
Un descripteur avec `allow` est enveloppé dans `mcp-proxy.mjs` ; les listes sont
exportées après le fichier de secrets, qui ne peut donc pas les élargir.

    for c in approvals office365 qonto dolibarr swing; do mount-connector.sh "$c" --preset --no-restart; done
    cd /opt/mndt-front && docker compose restart workbench

Pré-requis par connecteur, dans `/data/mndt/live/connectors/` (mode 600) :

- `office365.env` : `OFFICE365_TENANT_ID`, `OFFICE365_CLIENT_ID`,
  `OFFICE365_CLIENT_SECRET` (ou `OFFICE365_CLIENT_SECRET_FILE`). Mode
  `application` : la boîte lue est celle de l'auteur de la mention, publiée par
  le workbench dans `/state/actor/mission-actor.json`, limitée à `datanalysis.re` ;
- `qonto.env` : rien de secret ; le cache OAuth `mcp-remote` de Qonto est déposé
  dans `/data/mndt/live/mcp-auth`, comme pour Attio ;
- `dolibarr.env` : `DOLIBARR_URL`, `DOLIBARR_API_KEY` d'un compte de service en
  lecture ; le paquet `dolibarr_mcp` dans `tools/dolibarr-mcp/src`, ses
  dépendances dans `tools/dolibarr-mcp/site` ;
- `swing.env` : `SWING_API_URL`, `SWING_USERNAME`, `SWING_PASSWORD`,
  `SWING_DEFAULT_PROJECT_ID` ; `mcp/swing_mcp.py` de Swing dans
  `tools/swing/src/mcp`, ses dépendances dans `tools/swing/site`.

Pour un tenant rendu par `create-tenant.sh`, `tenant/install-connectors.sh <slug>`
fait tout cela : il copie le code (fichiers `*.py` seuls), installe les
dépendances figées (`connectors/runtime/`) dans des conteneurs jetables
(`pip --target` sous Python 3.11, `npm ci` de `mcp-remote` dans l'image du
workbench), vérifie l'import dans l'image, ne monte que les connecteurs dont
les secrets sont en place (noms vérifiés, valeurs jamais lues à l'écran), puis
redémarre le workbench et complète les connecteurs des agents
(`connectors/attach-agent-connectors.mjs`). Rien n'est téléchargé au démarrage
du workbench. `tenant/check-connectors.sh <slug> [--live]` lance chaque
connecteur dans le workbench comme un tour, affiche les outils visibles, vérifie
qu'un outil d'écriture est refusé par le proxy et, avec `--live`, fait une
lecture réelle dont il n'affiche que la taille.

`mcp-proxy.mjs` et `office365-mcp.mjs` sont copiés dans `/data/mndt/live/tools`,
`render-connectors.py`, `catalog.json` et `patchfile.py` dans `/opt/mndt-front/gateway`.

Garde des fichiers de patch, le 13/11 : `render-connectors.py`,
`llm/render-llm-routes.py` et tout script qui écrit un `cordis.patch.yml`
passent par `patchfile.py` (PyYAML requis sur l'hôte, paquet `python3-yaml`).
Il lit le fichier dans l'état où il est (absent, `[]` de dsh, tableau en flux
ou en bloc, `[]` suivi d'un bloc), ne retire que les lignes de l'appelant, garde
telles quelles toutes les autres (celles de l'interface, les `!!js`), relit le
résultat puis écrit par renommage. Un fichier ou un résultat qui ne se parse pas
est refusé avec sa raison, sans rien écrire. Vérifier un fichier :
`python3 patchfile.py <fichier> --check`.

Durcissement du proxy, le 12/11 : une liste `MCP_PROXY_DENY` l'emporte sur
`MCP_PROXY_ALLOW` ; un lot JSON-RPC est filtré élément par élément ; une ligne
que le proxy ne sait pas lire est refusée au lieu d'être transmise. Avant, un
`tools/call` dans un lot, ou une ligne contenant `NaN` (refusée par JavaScript,
acceptée par le `json` de Python), atteignait le serveur sans filtre.

### Contrôle

`MNDT_PUBLIC_HOST=equipe.datanalysis.re MNDT_SMOKE_CONNECTORS="approvals office365 qonto dolibarr swing" MNDT_SMOKE_LLM_ROUTES=1 smoke.sh`

Depuis #78, sur le tenant d'equipe, le jeton du shell et son journal ne sont plus sous `/data/mndt/<slug>/live` mais dans le volume `launch` du workbench (`/run/mndt-launch`) ; `smoke.sh` l'y lit (`MNDT_WORKBENCH_CONTAINER=mndt-<slug>-workbench-1`). Sur l'hote, ce volume est `/var/lib/docker/volumes/mndt-<slug>_launch/_data/`. La mise a jour d'une instance d'equipe et ses controles sont decrits dans le guide `mise_en_route_instance_equipe.md` (§13.0, §13.1, §14), hors depot.
vérifie en plus : chaque connecteur avec `allow` passe par le proxy, le proxy
déployé refuse `dolibarr_raw_api`, les deux routes sont déclarées et aucune clé
n'est écrite dans la composition.

## Joindre le H100 vLLM depuis l'instance dédiée (procédure, 12 novembre)

Décision de Stéphane : `@qwen` passe par le vLLM du H100. Cette procédure n'a pas
été exécutée. Elle se lance **depuis la future instance dédiée**, après sa
création, et ne fait que des lectures : aucune commande ici ne touche au H100,
à ses interfaces, à son pare-feu ou au réseau privé. Si un test échoue, on le
note et on le remonte à Stéphane ; on ne corrige rien côté H100 sans fenêtre
décidée par lui.

Valeurs à poser dans le shell (aucune n'est secrète) :

    H100_PUBLIC_IP=51.159.151.86
    H100_PRIVATE_IP=            # adresse du H100 sur le réseau privé, lue dans la console Scaleway
    VLLM_PORT=8000

L'adresse privée peut manquer : l'interface privée du H100 a été retirée le
07/11. Dans ce cas, on saute le test privé et on le signale.

La clé, si vLLM tourne avec `--api-key`, est lue dans `model.env` sans être
affichée :

    auth=()
    key=$(grep -E '^VLLM_API_KEY=' /data/mndt/live/model.env | cut -d= -f2-)
    [ -n "$key" ] && [ "$key" != placeholder ] && auth=(-H "Authorization: Bearer $key")

### 1. Port ouvert

    nc -zv -w 3 "$H100_PRIVATE_IP" "$VLLM_PORT"
    nc -zv -w 3 "$H100_PUBLIC_IP" "$VLLM_PORT"

### 2. Code HTTP de `/v1/models`

    for ip in "$H100_PRIVATE_IP" "$H100_PUBLIC_IP"; do
      [ -n "$ip" ] || continue
      printf '%s -> ' "$ip"
      curl -sS -m 8 -o /dev/null -w '%{http_code}\n' "${auth[@]}" "http://$ip:$VLLM_PORT/v1/models"
    done

Attendu : `200`. Un `401` signifie que vLLM exige une clé et que
`VLLM_API_KEY` manque ou est fausse. `000` ou un délai dépassé signifie que le
chemin réseau est fermé.

### 3. Identifiant du modèle servi

    curl -sS -m 8 "${auth[@]}" "http://${H100_PRIVATE_IP:-$H100_PUBLIC_IP}:$VLLM_PORT/v1/models" \
      | jq -r '.data[] | "\(.id)\tmax_model_len=\(.max_model_len // "?")"'

L'identifiant affiché devient `VLLM_QWEN_MODEL`, et `max_model_len` sert à
vérifier le `contextWindow` de 131072 déclaré dans
`llm/routes.patch.yml.template`.

### 4. L'IP publique ne répond pas sans clé

Sans clé, on vérifie aussi que l'IP publique ne répond pas à n'importe qui :

    curl -sS -m 8 -o /dev/null -w '%{http_code}\n' "http://$H100_PUBLIC_IP:$VLLM_PORT/v1/models"

Si ce test répond `200` sans clé, le modèle est ouvert sur Internet : à signaler
à Stéphane, sans rien changer.

### 5. Lecture du résultat

| Privé | Public | Suite |
|---|---|---|
| 200 | refusé ou 401 | `VLLM_QWEN_BASE_URL=http://$H100_PRIVATE_IP:8000/v1`, route recommandée |
| fermé ou absent | 200 avec clé | `VLLM_QWEN_BASE_URL=http://$H100_PUBLIC_IP:8000/v1` en attendant ; le trafic passe en clair sur Internet, à faire valider par Stéphane |
| fermé | fermé | `@qwen` ne peut pas répondre ; le signaler, ne pas ouvrir de port ni rattacher d'interface sans fenêtre |

Puis, sur l'instance, avec les deux valeurs retenues dans `model.env` :

    python3 llm/render-llm-routes.py --env-file /data/mndt/live/model.env --print

`--print` montre le bloc sans l'écrire. On l'écrit (sans `--print`) une fois le
résultat validé.

## Coffre des connexions personnelles (douzième)

« Mes connecteurs » ne s'allume que si l'instance a le lecteur du coffre :

1. Dans la console Scaleway, projet `mndt-coffre` : le secret `mndt-datanalysis-vault-key` (32 octets, ou leur base64), et une application IAM qui ne peut que lire ses versions. Sa clé secrète n'est affichée qu'une fois.
2. Sur l'instance, en root : `/etc/mndt/datanalysis/vault-reader.env`, mode 600, avec trois lignes `SCW_SECRET_KEY=…`, `MNDT_VAULT_SECRET_ID=…`, `MNDT_VAULT_REGION=fr-par`. `create-tenant.sh` refuse un fichier lisible par d'autres.
3. Relancer `create-tenant.sh` avec les mêmes arguments : le fichier est monté en lecture seule dans le seul workbench (`/run/secrets/mndt-vault-reader`, hors de `/state` et de `/etc`), avec `MNDT_VAULT_READER_FILE`. `MNDT_PERSONAL_CONNECTIONS` vaut `0` : un tour garde le compte de l'espace tant que les lanceurs ne prennent pas la clé de leur acteur (`--enforce-personal-connections` le passe à `1`).
4. Le journal du workbench dit `vault key loaded (version N)`. Sans le fichier, il dit `the personal connections are off`, et rien ne change par rapport à la onzième, **tant qu'aucun membre n'a de connexion**. Un membre qui en a déjà une ne peut plus poster (503 `vault-unavailable`) : voir « Coffre retiré ou Secret Manager muet » ci-dessous.

Si Secret Manager ne répond pas, les connexions restent enregistrées mais inutilisables, et un message d'un membre qui en a une est refusé (503, `vault-unavailable`) : rien n'est gardé en clair. La lecture est retentée toutes les 5 minutes.

**Coffre retiré ou Secret Manager muet : un membre qui a une connexion ne peut plus poster nulle part.**
- L'API répond `503` avec le code `vault-unavailable` à chacun de ses messages, dans tous les canaux et dans sa lane. L'écran en fait une phrase.
- Le journal du workbench dit pourquoi : `vault reader file absent`, `unreadable`, `malformed (…)` ou `readable by others`, ou bien `Secret Manager not reached (…)`. La valeur n'est jamais écrite.
- `create-tenant.sh` relancé sans le fichier, alors que le coffre était monté, l'annonce par `WARNING personal connections now OFF`.
- Deux sorties possibles :
  1. remettre le fichier (root, mode 600), puis relancer `create-tenant.sh` ;
  2. faire retirer leurs connexions par les membres (« Mes connecteurs », Déconnecter). Cela marche sans clé, et aussi pour un connecteur sorti du catalogue.

**Modifier le fichier du lecteur : redémarrer le workbench ensuite.**
- Le fichier est monté seul. Une rotation par renommage (éditeur, `mv`) n'est donc pas vue par le conteneur, qui garde l'ancien fichier. Mesuré en répétition (`vault-file-measured`) : après un `mv` d'un nouveau fichier, le workbench en marche lit toujours l'ancien ; il ne lit le nouveau qu'après `docker restart`. Une nouvelle clé ne prend donc effet qu'au redémarrage.
- Après toute modification (nouvelle clé IAM, autre secret), lancer `docker compose -f /opt/mndt/datanalysis/docker-compose.yml restart workbench`.
  - C'est le compose que rend `create-tenant.sh` (`/opt/mndt/<slug>/docker-compose.yml`, projet `mndt-<slug>`).
  - Le conteneur s'appelle donc `mndt-datanalysis-workbench-1`, car le gabarit ne fixe pas son nom.
- **Clé IAM suspecte : la révoquer d'abord chez Scaleway.**
  - Désactiver ou supprimer la clé API de l'application IAM, dans la console, projet `mndt-coffre`.
  - Ensuite seulement, toucher au fichier. Mesuré en répétition : un `rm` sur l'hôte ne coupe rien tant que le workbench tourne, il continue de lire l'ancien fichier. C'est le redémarrage suivant qui échoue : le workbench ne repart pas et mndt reste arrêté jusqu'à ce que le fichier soit remis. Pour changer de clé, écrire le nouveau fichier à la place de l'ancien (root, mode 600), puis redémarrer le workbench ; ne jamais redémarrer entre un `rm` et la remise du fichier.
  - Après la révocation, Secret Manager répond `unauthorized`. Le workbench oublie alors les clés déjà lues dans les 5 minutes, à sa lecture suivante.
- Le fichier doit appartenir à l'utilisateur qui lance `create-tenant.sh`, donc à root en production. Lancé en root, `create-tenant.sh` refuse un fichier qui n'appartient pas à root, avec ce message : `is not owned by root (chown root:root it)`. Rien n'est écrit dans ce cas. Le fichier ne doit contenir que les trois lignes ci-dessus. Une ligne `MNDT_VAULT_API` le fait refuser par `create-tenant.sh`, avant toute écriture, quelle que soit sa forme (`NOM=`, `NOM:`, `NOM` seul). Au démarrage, le workbench la refuse aussi, mais seulement sous la forme `NOM=` : l'adresse de Secret Manager est figée, https://api.scaleway.com.
- `model.env` ne doit poser ni `NODE_TLS_REJECT_UNAUTHORIZED` (sauf `1`), ni `NODE_EXTRA_CA_CERTS`, ni de `NODE_OPTIONS` autre que celui de l'image. `create-tenant.sh` les refuse ; s'ils sont ajoutés après coup, le workbench refuse d'ouvrir le coffre et le journal nomme la variable (`vault reader refused: …`).

## Ordinateur et cartes liés au tour qui les demande (quatorzième, sujet E)

Chaque tour publie un jeton qui lui est propre, avec son acteur, dans `/state/actor/mission-actor.json`. Le fichier est écrit en entier puis renommé, en mode 600, propriété de l'uid du workbench (root), qui est aussi celui des connecteurs. Les connecteurs `machine`, `approvals` et `office365` lisent ce fichier une seule fois par appel d'outil. L'API n'accepte une action sur l'ordinateur, une carte ou une demande d'aide qu'avec le jeton du tour en cours.

**Ordre de mise à jour, obligatoire.** Les connecteurs que le workbench exécute sont des copies, rangées dans `live/tools` et installées par `create-tenant.sh`. L'image ne les remplace pas.

1. Relancer `create-tenant.sh` de cette version avec les mêmes arguments. Il renouvelle les copies `approvals-mcp.mjs`, `office365-mcp.mjs`, `machine-mcp.mjs`, `mcp-proxy.mjs`, `facts-mcp.mjs`, `mcp-check.mjs` et `workbench-entrypoint.sh`, ainsi que l'empreinte `MNDT_TOOLS_CODE`.
2. `docker compose up -d` sur la nouvelle image.
3. `seed-team.sh`, comme d'habitude.
4. Contrôle : dans le journal du workbench, la dernière ligne qui commence par `host-mndt: the connector copies in /opt/mndt-tools` doit se terminer par `are this image's`. Si elle nomme des fichiers (`… are not this image's: machine-mcp.mjs, …`), la version est incomplète : relancer `create-tenant.sh` de cette version.
   Si elle dit `could not be checked: this image lacks …`, l'image ne contient pas ses propres sources de connecteurs : rien n'a été comparé, et la version n'est pas validée.

   Ce contrôle porte sur les sept fichiers du dossier d'outils : approvals-mcp.mjs, mcp-proxy.mjs, office365-mcp.mjs, facts-mcp.mjs, mcp-check.mjs, machine-mcp.mjs et workbench-entrypoint.sh. Il ne couvre pas :
   - `render-connectors.py`, `catalog.json` et `patchfile.py`, que create-tenant.sh copie dans le dossier de la passerelle, que le workbench ne monte pas ;
   - les descripteurs de `/state/connectors`, qui sont des données du tenant, rendus par `seed-team.sh` et `mount-connector.sh`.
   Pour ceux-là, l'ordre de mise à jour reste la seule garantie : `create-tenant.sh`, puis `seed-team.sh`.

Si l'image est mise à jour sans `create-tenant.sh` :
- l'ancien connecteur `machine` n'envoie pas de jeton, donc toute action sur l'ordinateur est refusée (403 `machine-run-ended`) ;
- l'ancien connecteur `approvals`, pendant un tour, nomme le tour sans jeton, donc ses cartes et ses demandes d'aide sont refusées (409 `run-ended`).

Rien n'agit au nom d'un autre membre, mais l'ordinateur et les cartes ne marchent plus.

**Retour arrière.** Relancer `create-tenant.sh` de la version précédente, puis `up -d` sur son image. Les anciennes copies et l'ancienne API vont ensemble. Le fichier d'acteur est remis à zéro à chaque démarrage : l'entrée du workbench supprime l'enregistrement et les `.tmp` laissés par un arrêt brutal.

**Retour arrière de la 14e vers la 13e (32b163d380) : une étape de plus, avant l'ancienne image.** La 13e servirait telles quelles deux informations que la 14e écrit dans `state.json` : le canal d'origine d'une carte personnelle (`askedFrom`) et la présence des réflexions masquées d'un tour (`traceReasoningKinds`). Services arrêtés (`docker compose stop`, jamais `down`), image de la 14e encore présente :

```
U=$(stat -c %u $L/state.json)
docker run --rm -u $U -v $L:/state --entrypoint node mndt-workbench:<14e> /app/packages/host/mndt/deploy/rollback-fourteenth.mjs /state
docker run --rm -u $U -v $L:/state --entrypoint node mndt-workbench:<14e> /app/packages/host/mndt/deploy/rollback-fourteenth.mjs /state --apply
chmod 600 "$(ls -t $L/state.json.before-rollback-* | head -1)"
```

La première ligne compte seulement. La deuxième sauvegarde `state.json` en `state.json.before-rollback-<date>` (même mode), puis retire ces deux champs et rien d'autre. La troisième rend cette sauvegarde lisible par son propriétaire seul. Ensuite seulement, dans cet ordre : `create-tenant.sh` de la 13e avec les mêmes arguments, `docker compose up -d` sur son image, puis le `seed-team.sh` de la 13e. La répétition de mise à jour joue ces commandes dans cet ordre et vérifie que la 13e sert à nouveau les canaux, les messages, les notes et les cartes d'avant, et accepte un nouveau message (`update-rollback-fourteenth-fields`).

## Membres ajoutés et retirés depuis l'écran (service des membres)

Le workbench exécute des agents : il ne doit pas pouvoir ouvrir l'accès en écrivant un fichier. Un service dédié, `members`, écrit désormais seul la table des rôles et la liste de connexion du proxy. Le workbench lit l'une et l'autre, en lecture seule. La décision et son analyse sont dans `contrat-membres.md`.

| Quoi | Où | Écrit par | Lu par |
|---|---|---|---|
| table des rôles | `/data/mndt/<slug>/members/grants.json` (600, dossier 700, uid 65532) | service `members` | workbench (`/run/mndt-members`, lecture seule) |
| liste de connexion | `/etc/mndt/<slug>/signin/authenticated_emails` (640, uid 65532) | service `members` ; `create-tenant.sh` à l'installation | proxy (`/etc/mndt-front/signin`), workbench (`/run/mndt-signin`, lecture seule) |
| clé du service | `/etc/mndt-members/<slug>/members_key` (400, uid 65532 ; dossier 700), hors du dossier `/etc/mndt/<slug>` que le proxy monte en entier | `create-tenant.sh` | service `members`, passerelle ; jamais le workbench ni le proxy |
| domaines de chaque membre | `/data/mndt/<slug>/live/member-domains.json` | workbench (API) | workbench |

**Mise à jour depuis une version sans service des membres.**
1. Relancer `create-tenant.sh` de cette version, avec les mêmes arguments.
   - Il déplace `live/grants.json` vers `members/grants.json`, une seule fois. Avant la copie, il vérifie que c'est un fichier ordinaire (jamais un lien) et un JSON avec une liste `grants`. Il compare ensuite la copie octet par octet.
   - L'ancien fichier est renommé `grants.json.moved-to-members` et n'est plus jamais lu. La marque `/data/mndt/<slug>/members-moved` dit que le déplacement est fait.
   - Si la table manque après cela, le script s'arrête et le dit. Il ne la refait pas et ne la reprend pas de l'état : il faut la restaurer depuis une sauvegarde (`grants-*.json`).
   - Entre ce script et `up -d`, l'ancien workbench ne trouve plus sa table et répond 503. Enchaîner les deux.
   - Il crée la clé dans `/etc/mndt-members/<slug>/`, hors du dossier que monte le proxy. Une ancienne `members_key` laissée dans `/etc/mndt/<slug>/` est supprimée, jamais réutilisée.
   - Il crée le dossier `signin/` et la liste, puis réécrit `oauth2.cfg` sur le nouveau chemin.
2. `docker compose up -d` sur la nouvelle image. Le proxy est recréé une fois, parce que sa configuration change. Ensuite, un ajout ou un retrait ne le recrée plus : l'empreinte ne porte plus que sur `oauth2.cfg`.
3. Au premier démarrage, le workbench recopie dans `member-domains.json` les domaines que portait encore la table des rôles. Il ouvre aussi `member-changes.json`, son relevé des rôles. Dès que ce fichier existe, la recopie ne se refait jamais, même si `member-domains.json` manque.
4. Le service écrit `mndt members: started, the sign-in list is in step with the role table`.
5. La commande `render-authenticated-emails.py` à lancer à la main après chaque changement disparaît.

**Suivi des changements.**
- Le service écrit chaque changement accepté dans `members/changes.jsonl`, un fichier en ajout seul que le workbench lit seulement.
  - Avant d'écrire la table, il écrit une ligne « intended » sur le disque.
  - Après, il écrit « applied », ou « abandoned » si l'écriture a échoué.
  - À son démarrage, une ligne restée « intended » est tranchée d'après la table, mais seulement si la table est lisible, non vide et avec un propriétaire.
- Le workbench ne suit que les lignes « applied », à son démarrage, toutes les 30 s et à chaque appel de la passerelle.
  - Chaque changement est journalisé une seule fois, repéré par son identifiant.
  - Une arrivée commence sans domaine.
- Un départ efface les domaines et les connexions de la personne, à trois conditions :
  - le relevé est entier ;
  - sa dernière ligne pour cette personne est ce retrait ;
  - la table brute, relue juste avant, ne la nomme sur aucune ligne, même invalide, et la table est lisible, non vide et avec un propriétaire.
  Le coffre refait cette vérification sous son propre verrou. Une personne revenue garde tout.
- Une personne absente de la table sans retrait (ligne invalide, table modifiée à la main) n'a plus accès. Elle est signalée une fois, et rien n'est effacé.
- `member-changes.json`, à côté de l'état, ne garde que l'avancement. Perdu ou modifié, il ne fait jamais effacer une personne présente.
- Si le relevé ne peut pas s'écrire :
  - un retrait passe quand même : la table et la liste sont écrites, l'accès est coupé, et la réponse porte `erasure: 'not-recorded'` ;
  - le service garde les lignes du retrait en mémoire et les réécrit jusqu'à réussir ;
  - s'il redémarre avant, il ne déduit rien de la table : la personne est signalée absente, et il faut la retirer de nouveau depuis l'écran ;
  - un ajout est refusé (503 `ledger-unwritable`).
- Une réponse 504 de la passerelle veut dire « état inconnu », jamais « rien n'a changé » : relire les membres.
- Le propriétaire de l'instance garde l'accès même si sa propre ligne est invalide. L'avertissement du service dit comment réparer la table.

**Un retrait.**
- L'API refuse la personne dès la requête suivante.
- Le proxy relit la liste et refuse son cookie dans les secondes qui suivent. Le délai sera mesuré en répétition.
- Si la liste ne s'écrit pas, le retrait n'est pas défait pour autant : la réponse dit `sessions: 'still-open'`, et le service réessaie toutes les 5 s.
- Ses domaines sont effacés, et une personne qui revient repart sans domaine.

**Retour arrière vers la version précédente.** Les services sont arrêtés (`docker compose stop`, jamais `down`).
1. Recopier la table actuelle `members/grants.json` sur `live/grants.json`, en mode 600. Sans cela, l'ancienne version relirait une table d'avant, et une personne retirée depuis l'écran reviendrait. La répétition le vérifie (`update-rollback-removed-stays-out`).
2. Relancer `create-tenant.sh` de la version précédente : il réécrit `authenticated_emails` à son ancien chemin et `oauth2.cfg`.
3. `up -d` sur son image, puis `seed-team.sh`.

Le service `members` ne figure plus dans l'ancien compose : il reste arrêté. Pour remonter ensuite à cette version, recopier d'abord `live/grants.json` sur `members/grants.json`, si des rôles ont changé entre-temps. Comme la marque de déplacement existe, `create-tenant.sh` s'arrête tant que `live/grants.json` est là. Il dit quoi faire : recopier ce fichier sur `members/grants.json` si des rôles ont changé, puis le renommer en `grants.json.moved-to-members`. Il ne choisit jamais en silence.

Les personnes retirées pendant que l'ancienne version tournait perdent l'accès, mais leurs connexions ne sont pas effacées, car l'ancienne version ne tient pas le relevé. Une fois la nouvelle version démarrée, l'écran Réglages > Membres les liste parmi les personnes « sans rôle, connexions non effacées » (champ `unerased`). Les retirer de nouveau enregistre le retrait et lance l'effacement. C'est le même geste qu'après un retrait que le service n'a pas pu enregistrer (`erasure: 'not-recorded'` suivi d'un redémarrage). Les domaines donnés depuis cette version restent dans `member-domains.json` et ne sont pas relus par l'ancienne version. Ce retour arrière doit être répété sur image avant toute fusion.

## Actions sortantes fermées (25/12, lot 1a)

**Règle.** L'hôte refuse, au point où l'appel passe, tout outil qu'aucune liste ne nomme. Cela vaut pour un tour, une tâche, une mission, une automatisation, une aide entre agents et un conseil. L'agent lit une seule phrase, « Je ne peux pas faire cette action depuis mndt pour le moment. ». Aucun réglage du serveur ne rouvre une action : il faut changer le code.

- **Ordinateur des agents** : ouvrir une page d'un site nommé par le propriétaire (plus bas), la lire, la capturer, la fermer. Le clic, la saisie, le terminal et le bureau sont refusés par l'API (403 `machine-action-closed`), même avec un ancien descripteur `machine_*`. Un nouvel espace ne donne plus l'ordinateur à @assistant.
- **Missions et automatisations** : les outils de lecture du catalogue (`read`), les faits et les cartes. Jamais l'ordinateur, jamais un connecteur monté à la main, même avec `--allow`.
- **Tâche dans une lane** : les connecteurs de son agent, sans l'ordinateur.
- **Connecteur sans `--allow`** : aucun outil ouvert. Le journal le dit au démarrage et `GET /connectors` le porte (`closed`).

- **Un outil par son nom** : le catalogue nomme chaque outil de Qonto, Dolibarr et Swing, sans `list_*` ni `get_*`. Un outil ajouté par une version future reste fermé tant que personne ne l'a lu et nommé. Qonto est un service distant, sans version figée : ces noms sont la seule protection.
- **Un seul fichier par serveur**, à son nom (`qonto.json`). Un fichier qui annonce un autre serveur n'ouvre rien, et ferme celui qu'il annonce.

**Les descripteurs déjà montés gardent leurs anciennes listes** (`list_*`) jusqu'à leur remontage. Après `create-tenant.sh`, depuis le dossier `deploy` de la nouvelle version :

```bash
D=/data/mndt/datanalysis/live; A=/opt/mndt/datanalysis
for c in qonto dolibarr swing; do
  [ -f "$D/connectors/$c.json" ] || continue
  MNDT_HOME=$D MNDT_FRONT=$A RENDER_SCRIPT=$A/gateway/render-connectors.py CONNECTOR_CATALOG=$A/gateway/catalog.json \
    bash mount-connector.sh "$c" --preset --no-restart
done
docker compose -f $A/docker-compose.yml restart workbench
```

Cette vérification ne doit ensuite rien rendre :

```bash
jq -r 'select(any((.allow // [])[], (.read // [])[]; endswith("*"))) | input_filename' /data/mndt/datanalysis/live/connectors/*.json
```

### La messagerie et l'agenda, dans la lane seulement

**Règle.** Un connecteur qui lit ce qui appartient à une personne porte `personal` dans `connectors/catalog.json` (aujourd'hui `office365`). L'hôte ne l'ouvre que si la personne pour qui le tour agit est seule à lire le résultat (`src/personal-sources.ts`) :

| Où va le résultat | Messagerie et agenda |
|---|---|
| Lane de la personne, tâche ou briefing publié dans sa lane | ouverts |
| Mission ou automatisation privée | ouverts |
| Canal, même avec un seul membre ; direct ; tâche publiée dans un canal ; aide ou étape d'un tour de canal | fermés |
| Mission visible de l'équipe | fermés |

L'agent répond alors : « Je ne lis tes mails et ton agenda que là où tu es le seul à lire ma réponse, comme dans ta lane. » Aucun réglage ne rouvre l'accès, et cocher `office365` dans un canal n'y change rien.

Pour `office365`, rien à remonter : l'hôte lit le catalogue de son image, donc un descripteur monté avant cette version est couvert, comme le même programme monté sous un autre nom.

**Un connecteur monté à la main avant cette version, sans réponse à `--personal`, se ferme dans les canaux.** Le journal le dit au démarrage et `GET /connectors` le porte (`personalNotice`). S'il sert à toute l'équipe, le remonter avec `--personal non`. À relever **avant** l'installation, en lecture seule :

```bash
for f in /data/mndt/datanalysis/live/connectors/*.json; do
  jq -r 'select(has("personal") | not) | .serverName' "$f"
done | grep -vxE 'approvals|workbench_facts|office365|qonto|dolibarr|swing|machine'
```

**Une mission relit sa règle à chaque appel** : ouverte à l'équipe pendant qu'elle tourne, elle ne lit plus la messagerie. Si elle l'a lue, ou si on ne le sait pas (mission d'une version antérieure), seule la personne qui l'a demandée peut l'ouvrir à l'équipe, après confirmation.

**Ouvrir un mail** (`mail_open`) : le texte seul, 20 000 caractères au plus, sans pièce jointe, sans image chargée ni lien suivi. Aucune autorisation Microsoft de plus que `Mail.Read`. Un descripteur déjà monté ne l'offre qu'après `create-tenant.sh` (qui renouvelle `office365-mcp.mjs`), puis `mount-connector.sh office365 --preset`.

### Les sites que l'Ordinateur des agents peut ouvrir

La liste est vide à l'installation : rien ne s'ouvre, et l'agent le dit. Le propriétaire de l'instance la tient sur le serveur, dans `/etc/mndt/<slug>/machine-sites/sites.txt`. `create-tenant.sh` crée ce fichier une fois, puis n'y touche plus. Aucun écran ni aucun agent ne peut le modifier : l'espace de travail et `egress` le montent en lecture seule.

```
exemple.fr        # ce site exactement ; www.exemple.fr est un autre site
*.client.re       # client.re et tous ses sous-domaines
```

- Une ligne par site, en minuscules, sans `https://`, chemin ni port. Une ligne mal écrite n'ouvre rien. Un changement vaut dès la page suivante, sans redémarrage. Un site retiré perd aussi ses connexions ouvertes, en 5 secondes environ.
- **Deux contrôles** : l'API avant de demander la page, puis `egress` à chaque connexion, avant de résoudre le nom. Une redirection, un script ou un cadre vers un site hors liste n'aboutit donc pas. Le `http` simple est refusé partout.
- **Conséquence à connaître** : les images, polices et scripts d'une page venant d'un autre domaine ne se chargent pas, sauf si ce domaine est listé. La page peut s'afficher sans mise en forme.
- **Ce que la liste ne protège pas** : un site listé reçoit ce que l'agent met dans l'adresse. Ne pas lister un site où n'importe qui peut lire ou publier (hébergeur de pages, raccourcisseur, réseau social, formulaire public), ni un suffixe partagé par plusieurs propriétaires, comme `*.co.uk` ou `*.github.io` : il ouvrirait aussi les sites de n'importe qui. Le programme ne le refuse pas, aucune liste de suffixes n'est tenue.
- Chaque ouverture part d'un navigateur vide, sans cookie ni session de la page précédente. Ce n'est jamais celui du bureau de la personne.
- **La liste vaut pour tout l'ordinateur**, pas seulement pour la page de l'agent : son bureau et tout programme qui y tourne sortent par le même `egress`. Liste vide : aucun web, pour personne, sur cet ordinateur. Aujourd'hui une personne n'y navigue pas à la main (son écran n'offre que Démarrer et Arrêter), son propre PC n'est pas concerné.

**Avant de rouvrir le terminal, les clics ou le bureau aux agents** : `egress` contrôle le nom que demande `CONNECT`, pas le nom annoncé ensuite dans le chiffrement (SNI). Chromium envoie le même nom aux deux endroits. Un programme hostile dans l'ordinateur pourrait en annoncer un autre et joindre, par un hébergeur partagé (CDN), un site hors liste. Aucun agent ne peut lancer de programme aujourd'hui. Ce point est à fermer d'abord.

Le navigateur vide et la phrase claire après une redirection refusée demandent de reconstruire les images `mndt-pc` et `mndt-machines` (`build-machines.sh`). Le refus lui-même est dans `egress` et n'en dépend pas.

**Relevé avant installation**, en lecture seule. Il n'affiche ni commande, ni environnement, ni clé :

```bash
L=/data/mndt/datanalysis/live
echo "== connecteurs montes sans liste d outils (allow)"
for f in $L/connectors/*.json; do jq -r 'select(.serverName != "workbench_facts" and ((.allow // []) | length == 0 or any(. == "*"))) | "  \(.serverName // input_filename)"' "$f"; done
echo "== connecteurs montes a la main (sans liste read : perdus pour les missions et automatisations)"
for f in $L/connectors/*.json; do jq -r 'select(.read == null and ((.serverName // "") | IN("approvals","machine","workbench_facts") | not)) | "  \(.serverName // input_filename) : allow = \((.allow // []) | join(", "))"' "$f"; done
echo "== automatisations actives"
jq -r '.items[]? | select(.enabled == true) | "  \(.id) | \(.name) | \(.kind) | \(.at) | derniere issue : \(.lastOutcome // "aucune")"' $L/automations.json
echo "== taches actives"
jq -r '. as $s | .schedules[]? | select(.state == "active") | .agentId as $a | "  \(.id) | \(.title) | \(.destination.kind) | connecteurs de l agent : \([$s.agents[]? | select(.id == $a) | .connectors[]?] | join(", "))"' $L/state.json
echo "== agents et canaux qui ont l ordinateur (machine)"
jq -r '(.agents[]? | select((.connectors // []) | index("machine")) | "  agent @\(.handle)"), (.channels[]? | select((.connectors // []) | index("machine")) | "  canal \(.id)")' $L/state.json
```

Un connecteur listé dans la première partie doit être remonté avec `--allow` avant l'installation, sinon ses agents le perdent.
