/* jslint node: true */
'use strict';

//
//  Sign-on from the board's hub: someone signed in at the hub opens this
//  board's terminal from there, and is logged in here without a handle or
//  an approval page.
//
//  The hub makes a ticket (a random string, good for a minute and once) and
//  puts it in a cookie, hub_signon, on the board's address at the hub,
//  which the hub serves. enig-term's WebSocket connection carries it here,
//  down the tunnel. The board sends it back to the hub with its tunnel
//  token and learns whom it is for: { did, handle }, and the portal on
//  the hub's map they came through, if any (atProto.publishing.places;
//  its menu is where they start). That identity then
//  goes the way of a web sign-in (core/atproto_web_sign_in.js): the user
//  linked to it is logged in, and someone with none links an account or
//  applies, as for AT login.
//
//  Off unless the sysop turns on atProto.hub.signOn, which trusts the hub's
//  word for who someone is. The board says so in its presence reports
//  (hub_presence.js), and the hub takes it only for boards it allows. Members
//  give a board the bare "atproto" scope alone (identity), so the board
//  misses nothing it would have had from its own sign-in.
//
//  The hub also sets a sign-on session cookie, hub_signon_session, beside
//  the ticket: when enig-term reconnects, or its page is reloaded, there is
//  no ticket left, and the board asks the hub about the session instead
//  (the same request, { bbs, session }). The hub answers while the session
//  and the hub session it came from last (up to 12 hours), and while the
//  person still lets the hub sign them in; signing out of the hub ends it.
//  A reconnect starts at the usual first menu, not a portal's.
//
//  Checks: the connection comes from the board's own address at the hub (or
//  another of its web sign-in origins), so no other site's page can use a
//  cookie; anything that fails leaves the connection to log in as usual.
//

//  ENiGMA½
const Config = require('../config.js').get;
const Log = require('../logger.js').log;
const { hubSettings } = require('./hub_presence.js');
const WebSignIn = require('./web_sign_in.js');

//  deps
const _ = require('lodash');
const Protocols = require('./hub_protocols');

exports.TicketCookieName = 'hub_signon';
exports.SessionCookieName = 'hub_signon_session';
exports.RedeemPath = require('./hub_protocols').Xrpc.signOn;

exports.isEnabled = isEnabled;
exports.ticketOf = ticketOf;
exports.sessionOf = sessionOf;
exports.carriesSignOn = carriesSignOn;
exports.boardOrigin = boardOrigin;
exports.identityForConnection = identityForConnection;

//  test hooks
exports._setFetch = fn => {
    fetchImpl = fn;
};

let fetchImpl = (...args) => fetch(...args);

const RequestTimeoutMs = 10 * 1000;
const TicketRe = /^[A-Za-z0-9_-]{43}$/;
const DidRe = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,200}$/;
//  as a portal's name in atProto.publishing.places
const PortalRe = /^[a-z0-9][a-z0-9 -]{0,23}$/;

//  On here, and the hub settings complete: the hub must be told (presence
//  reports), and asked (with the token)
function isEnabled(config = Config()) {
    return (
        true === _.get(config, 'atProto.enabled') &&
        true === _.get(config, 'atProto.hub.signOn') &&
        null !== hubSettings().settings
    );
}

//  The ticket a WebSocket upgrade request carries, or null
function ticketOf(headers) {
    const ticket = WebSignIn.parseCookies(_.get(headers, 'cookie'))[
        exports.TicketCookieName
    ];
    return _.isString(ticket) && TicketRe.test(ticket) ? ticket : null;
}

//  The sign-on session a WebSocket upgrade request carries, or null
function sessionOf(headers) {
    const session = WebSignIn.parseCookies(_.get(headers, 'cookie'))[
        exports.SessionCookieName
    ];
    return _.isString(session) && TicketRe.test(session) ? session : null;
}

//  Whether a WebSocket upgrade request carries either
function carriesSignOn(headers) {
    return null !== ticketOf(headers) || null !== sessionOf(headers);
}

//
//  The board's own address at its hub: https://<name>.<the hub's host>,
//  where the hub serves the board's page and enig-term. A hub on 127.0.0.1
//  (development) gives none.
//
function boardOrigin() {
    const { settings } = hubSettings();
    if (!settings) {
        return null;
    }
    const url = new URL(settings.origin);
    if ('https:' !== url.protocol) {
        return null;
    }
    return `https://${settings.name}.${url.host}`;
}

function isAllowedOrigin(origin) {
    return (
        _.isString(origin) &&
        (origin === boardOrigin() || WebSignIn.isAllowedOrigin(origin))
    );
}

//
//  Who a WebSocket connection is signed in as by the hub, from its upgrade
//  request's |headers|: calls back with { did, handle } or null. Never fails.
//  Its ticket first (it may carry a portal); failing that, its sign-on
//  session.
//
function identityForConnection(headers, cb) {
    const none = () => setImmediate(() => cb(null, null));
    if (!isEnabled()) {
        return none();
    }
    const ticket = ticketOf(headers);
    const session = sessionOf(headers);
    if (!ticket && !session) {
        return none();
    }
    const origin = _.get(headers, 'origin');
    if (!isAllowedOrigin(origin)) {
        Log.info(
            { origin },
            'Hub sign-on: ticket on a connection from another site; ignored'
        );
        return none();
    }
    const bySession = () => (session ? ask({ session }, cb) : cb(null, null));
    if (!ticket) {
        return bySession();
    }
    return ask({ ticket }, (err, identity) =>
        identity ? cb(null, identity) : bySession()
    );
}

//  The hub's answer about a ticket or a session: { did, handle, portal,
//  viaHub } or null
function ask(what, cb) {
    const { settings } = hubSettings();
    fetchImpl(new URL(exports.RedeemPath, settings.origin).toString(), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${settings.token}`,
            [Protocols.Header]: Protocols.Board,
        },
        body: JSON.stringify({ bbs: settings.name, ...what }),
        redirect: 'error',
        signal: AbortSignal.timeout(RequestTimeoutMs),
    }).then(
        res =>
            res.text().then(text => {
                if (!res.ok) {
                    //  used, expired, or not for this board: log in as usual
                    Log.info(
                        { status: res.status },
                        what.session
                            ? 'Hub sign-on: the hub did not take the session'
                            : 'Hub sign-on: the hub did not take the ticket'
                    );
                    return cb(null, null);
                }
                let answer = null;
                try {
                    answer = JSON.parse(text);
                } catch (e) {
                    //  below
                }
                const did = _.get(answer, 'did');
                const handle = _.get(answer, 'handle');
                const portal = _.get(answer, 'portal');
                if (!_.isString(did) || !DidRe.test(did)) {
                    Log.warn('Hub sign-on: the hub answered with no DID');
                    return cb(null, null);
                }
                Log.info(
                    { did },
                    what.session
                        ? 'Hub sign-on: signed in again by the hub'
                        : 'Hub sign-on: signed in by the hub'
                );
                return cb(null, {
                    did,
                    handle: _.isString(handle) && handle ? handle : null,
                    portal: _.isString(portal) && PortalRe.test(portal) ? portal : null,
                    viaHub: true,
                });
            }),
        err => {
            Log.warn({ error: err.message }, 'Hub sign-on: could not reach the hub');
            return cb(null, null);
        }
    );
}
