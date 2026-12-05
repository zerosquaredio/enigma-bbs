/* jslint node: true */
'use strict';

//
//  The switch to the final record names (the hub's record_names.md, stage
//  3): the board's records under the draft names are deleted, once the
//  board is set to publish under the final ones. The account's permission
//  for the draft names lasts until it is connected again, so this runs
//  between setting the final prefix and connecting the account again,
//  with the board stopped.
//

const {
    recordTypes,
    assetTypes,
    objectTypes,
    placeTypes,
    DraftNsidPrefix,
    isFinal,
} = require('./const');
const AtProtoOAuth = require('./oauth_client');
const Config = require('../config').get;

const _ = require('lodash');

exports.draftCollections = draftCollections;
exports.dropDrafts = dropDrafts;

//  Every collection a board has published under the draft names
function draftCollections() {
    return _.uniq([
        ...Object.values(recordTypes(DraftNsidPrefix)),
        ...Object.values(assetTypes(DraftNsidPrefix)),
        ...Object.values(objectTypes(DraftNsidPrefix)),
        ...Object.values(placeTypes(DraftNsidPrefix)),
    ]);
}

//
//  Delete the account's records under the draft names. Refused unless the
//  board publishes under the final names, so a board still on the drafts
//  can't lose its records. With |dryRun|, only counts them. cb(err,
//  [{ collection, found, deleted }])
//
function dropDrafts({ dryRun = false } = {}, cb) {
    const Publishing = require('./publishing');
    const Assets = require('./assets');
    const prefix = _.get(Config(), 'atProto.publishing.nsidPrefix');
    if (!isFinal(prefix)) {
        return setImmediate(() =>
            cb(
                new Error(
                    `The board publishes under ${prefix || 'the draft names'}: set atProto.publishing.nsidPrefix to nexus.cyberspace first`
                )
            )
        );
    }
    const account = Publishing.getBoardAccount();
    if (!account) {
        return setImmediate(() => cb(new Error('No board account is connected')));
    }
    const out = [];
    const collections = draftCollections();
    const next = i => {
        if (i >= collections.length) {
            return cb(null, out);
        }
        const collection = collections[i];
        Assets.listAll(account.did, collection, (err, records) => {
            if (err) {
                return cb(err);
            }
            const done = { collection, found: records.length, deleted: 0 };
            out.push(done);
            if (dryRun) {
                return next(i + 1);
            }
            const one = j => {
                if (j >= records.length) {
                    return next(i + 1);
                }
                AtProtoOAuth.boardRequest(
                    account.did,
                    'POST',
                    'com.atproto.repo.deleteRecord',
                    { repo: account.did, collection, rkey: records[j].rkey },
                    err => {
                        if (err) {
                            return cb(err);
                        }
                        done.deleted += 1;
                        return one(j + 1);
                    }
                );
            };
            return one(0);
        });
    };
    return next(0);
}
