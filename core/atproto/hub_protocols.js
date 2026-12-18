/* jslint node: true */
'use strict';

//
//  The versions of the hub's protocols this board speaks, and the names of
//  its calls (the hub's build_versioned_interfaces.md): said on every call
//  in a Cyberspace-Protocol header, so the hub can tell, and refuse with a
//  reason a version it doesn't speak. A hub publishes what it speaks at
//  /.well-known/cyberspace.
//
exports.Header = 'Cyberspace-Protocol';
//  board 1.1: what a member gets of others' voices (listChatPeople's hear,
//  setVoice); 1.2: a room's sound from the door (setRoomSound), and a
//  member's sysop in the presence report (the hub's build_voice.md §2f
//  part 6); 1.3: setVoice's speak, typed lines spoken to the member (§2e);
//  1.4: moderate, typed moderation commands (/kick, /ban, ...: the hub's
//  plan H48)
exports.Board = 'board=1.4';
exports.Space = 'space=1.0';
//  1.1: a manifest's files say their level and how they were made
//  1.2: a board's gallery, its files and models with their paths
//  1.3: voices (kind voice, with a title) its members may speak in
exports.Leaf = 'leaf=1.3';

//  The board's calls by their XRPC names
exports.Xrpc = {
    reportPresence: '/xrpc/nexus.cyberspace.board.reportPresence',
    signOn: '/xrpc/nexus.cyberspace.board.signOn',
    getChatTicket: '/xrpc/nexus.cyberspace.board.getChatTicket',
    listChatPeople: '/xrpc/nexus.cyberspace.board.listChatPeople',
    listMutes: '/xrpc/nexus.cyberspace.board.listMutes',
    mute: '/xrpc/nexus.cyberspace.board.mute',
    report: '/xrpc/nexus.cyberspace.board.report',
    setVoice: '/xrpc/nexus.cyberspace.board.setVoice',
    setRoomSound: '/xrpc/nexus.cyberspace.board.setRoomSound',
    moderate: '/xrpc/nexus.cyberspace.board.moderate',
    //  served by the board: a file it offers, by its hash
    getFile: '/xrpc/nexus.cyberspace.leaf.getFile',
};

//  The hub's words about why it refused, from its answer: calls by XRPC
//  name answer {error: a name, message: the words}, older paths {error}
exports.reasonOf = function reasonOf(body, fallback) {
    if (body && 'object' === typeof body) {
        if ('string' === typeof body.message && body.message) {
            return body.message;
        }
        if ('string' === typeof body.error && body.error) {
            return body.error;
        }
    }
    return fallback;
};
