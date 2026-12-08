require('dotenv').config();
const { loadFonts } = require('./services/load-fonts');
loadFonts().catch(err => console.error('[fonts] Erreur init:', err));
const express    = require('express');
const path       = require('path');
const cors       = require('cors');
const helmet     = require('helmet');
const rateLimit  = require('express-rate-limit');
const passport   = require('./lib/passport');
const { APP_URL } = require('./lib/app-url');
const app        = express();

// ── Sécurité ──────────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({
    origin: APP_URL,
    credentials: true,
}));

// Rate limiters
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,   // 15 minutes
    max: 20,                     // 20 tentatives par IP
    message: { error: 'Trop de tentatives, réessayez dans 15 minutes' },
});
const apiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,    // 1 minute
    max: 60,                     // 60 requêtes par IP
    message: { error: 'Trop de requêtes, ralentissez' },
});
// Le dépôt d'une demande de support est ouvert aux visiteurs non connectés :
// sans plafond dédié, le formulaire devient un relais d'envoi d'emails
// (accusé de réception + alerte interne) actionnable par n'importe qui.
const ticketLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,   // 1 heure
    max: 5,                      // 5 demandes par IP
    message: { error: 'Trop de demandes envoyées, réessayez dans une heure' },
});

const stripeRoutes = require('./routes/stripe-routes');

// ⚠️ Le webhook Stripe vérifie la signature sur le corps brut. Il déclare
// lui-même son parseur (express.raw, dans stripe-routes.js) afin de rester
// autonome quel que soit l'endroit où le routeur est monté — c'est
// d'ailleurs ainsi que les tests le montent, seul.
//
// Il reste donc seulement à empêcher le parseur JSON global de le
// devancer : sinon req.body arriverait déjà désérialisé et la signature
// ne correspondrait plus. Ne pas remplacer ce filtre par un
// `app.use('/stripe/webhook', express.raw(...))` ici : le corps serait
// analysé deux fois, et ça ne tiendrait que sur un détail interne de
// body-parser (le marqueur `req._body`).
const jsonParser = express.json();
app.use((req, res, next) =>
    req.path === '/stripe/webhook' ? next() : jsonParser(req, res, next));
app.use(express.urlencoded({ extended: true }));
app.use(passport.initialize());

// Routes
const authRoutes    = require('./routes/auth-routes');
const apiRouter     = require('./routes/api');
const supportRoutes = require('./routes/support-routes');
app.use('/auth', authLimiter);
app.use('/countdown', apiLimiter);
app.use('/analytics', apiLimiter);
app.use('/support', apiLimiter);
app.post('/support/tickets', ticketLimiter);
app.use('/', authRoutes);
app.use('/', apiRouter);
app.use('/', supportRoutes);
app.use('/', stripeRoutes);

// ── Email preview (dev only) ─────────────────────────────────
// Garde « fail-closed » : la route n'existe que si EMAIL_PREVIEW=true est
// explicitement défini. Tester NODE_ENV !== 'production' aurait suffi en
// théorie, mais laisserait la route ouverte partout où la variable n'est
// pas renseignée — c'est exactement ainsi qu'elle s'est retrouvée publique.
const { previews } = require('./services/email-service');
app.get('/email-preview{/:template}', (req, res, next) => {
    if (process.env.EMAIL_PREVIEW !== 'true') return next();
    const name = req.params.template;
    if (!name || !previews[name]) {
        const list = Object.keys(previews).map(k =>
            `<li style="margin:6px 0"><a href="/email-preview/${k}" style="color:#2563eb;font-size:15px">${k}</a></li>`
        ).join('');
        return res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Email Previews</title></head>
<body style="font-family:sans-serif;padding:40px;max-width:600px;margin:0 auto">
<h1 style="font-size:24px">Email Previews</h1>
<p style="color:#666">Cliquez sur un template pour le visualiser :</p>
<ul>${list}</ul>
</body></html>`);
    }
    res.send(previews[name]());
});

// Fichiers statiques
app.use(express.static(path.join(__dirname, '../frontend/public')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Serveur démarré sur http://localhost:${PORT}`);
    // Jobs planifiés (relance d'activation) — après le listen pour ne pas
    // retarder le démarrage, et pour que Render voie le port ouvert au plus tôt
    require('./lib/scheduler').start();
});