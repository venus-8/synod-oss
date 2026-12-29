/* Flat nats.c options and out-pointer bridge. Synod behaviour stays in Blood. */
#include <nats/nats.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* How long one JetStream request may take: short, so that a silent server cannot hold the stop (MAIL-45). */
#define GATE_WAIT_MS 2000

/*
 * nats.c abandons a connection for good when a server refuses the same login twice, so the gate
 * keeps a handle that outlives its connections (MAIL-41). Calls hold the read lock; only
 * replacing the connection takes the write lock.
 */
typedef struct {
    pthread_rwlock_t lock;
    natsConnection *conn;
    natsOptions *opts;
    uint64_t generation;
    atomic_int async_error;
} gate_conn;

/* Without a handler nats.c prints an asynchronous error itself; the gate logs it as a JSON line. */
static void shim_async_error(natsConnection *conn, natsSubscription *sub, natsStatus error, void *closure) {
    (void)conn;
    (void)sub;
    atomic_store(&((gate_conn *)closure)->async_error, (int)error);
}

/* A failed first connection is retained and retried by nats.c so HTTP can start. */
static void shim_connected(natsConnection *conn, void *closure) {
    (void)conn;
    (void)closure;
}

static natsStatus gate_dial(gate_conn *gate) {
    natsConnection *conn = NULL;
    natsStatus status = natsConnection_Connect(&conn, gate->opts);
    if ((status == NATS_OK || status == NATS_NOT_YET_CONNECTED) && conn != NULL) {
        gate->conn = conn;
        return NATS_OK;
    }
    natsConnection_Destroy(conn);
    gate->conn = NULL;
    return status;
}

int32_t shim_connect(uint64_t *out, const char *url, const char *user, const char *pass) {
    *out = 0;
    gate_conn *gate = calloc(1, sizeof(*gate));
    if (gate == NULL) return (int32_t)NATS_NO_MEMORY;
    pthread_rwlock_init(&gate->lock, NULL);
    natsStatus status = natsOptions_Create(&gate->opts);
    if (status == NATS_OK) status = natsOptions_SetURL(gate->opts, url);
    if (status == NATS_OK && user[0] != '\0') status = natsOptions_SetUserInfo(gate->opts, user, pass);
    if (status == NATS_OK) status = natsOptions_SetTimeout(gate->opts, 500);
    if (status == NATS_OK) status = natsOptions_SetReconnectWait(gate->opts, 250);
    if (status == NATS_OK) status = natsOptions_SetMaxReconnect(gate->opts, -1);
    if (status == NATS_OK) status = natsOptions_SetFailRequestsOnDisconnect(gate->opts, true);
    if (status == NATS_OK) status = natsOptions_SetRetryOnFailedConnect(gate->opts, true, shim_connected, NULL);
    if (status == NATS_OK) status = natsOptions_SetErrorHandler(gate->opts, shim_async_error, gate);
    if (status != NATS_OK) {
        natsOptions_Destroy(gate->opts);
        pthread_rwlock_destroy(&gate->lock);
        free(gate);
        return (int32_t)status;
    }
    /* A server that refuses right now is dialled again by shim_reopen_if_closed. */
    (void)gate_dial(gate);
    *out = (uint64_t)(uintptr_t)gate;
    return (int32_t)NATS_OK;
}

static gate_conn *gate_of(uint64_t raw) { return (gate_conn *)(uintptr_t)raw; }

/* Holds the connection still until gate_release; NULL while there is none. */
static natsConnection *gate_acquire(uint64_t raw) {
    gate_conn *gate = gate_of(raw);
    pthread_rwlock_rdlock(&gate->lock);
    return gate->conn;
}

static void gate_release(uint64_t raw) { pthread_rwlock_unlock(&gate_of(raw)->lock); }

void shim_destroy(uint64_t raw) {
    gate_conn *gate = gate_of(raw);
    if (gate == NULL) return;
    natsConnection_Destroy(gate->conn);
    natsOptions_Destroy(gate->opts);
    pthread_rwlock_destroy(&gate->lock);
    free(gate);
}

int32_t shim_connection_ready(uint64_t raw) {
    if (raw == 0) return 0;
    natsConnection *conn = gate_acquire(raw);
    int32_t ready = conn != NULL && natsConnection_Status(conn) == NATS_CONN_STATUS_CONNECTED;
    gate_release(raw);
    return ready;
}

/* The status of the last asynchronous error since the last call, or 0. */
int32_t shim_take_async_error(uint64_t raw) { return (int32_t)atomic_exchange(&gate_of(raw)->async_error, 0); }

/* Changes whenever the server may have come back: a new connection, or a reconnect of one. */
uint64_t shim_epoch(uint64_t raw) {
    natsConnection *conn = gate_acquire(raw);
    natsStatistics *stats = NULL;
    uint64_t reconnects = 0;
    if (conn != NULL && natsStatistics_Create(&stats) == NATS_OK && natsConnection_GetStats(conn, stats) == NATS_OK)
        natsStatistics_GetCounts(stats, NULL, NULL, NULL, NULL, &reconnects);
    natsStatistics_Destroy(stats);
    uint64_t epoch = (gate_of(raw)->generation << 32) | (reconnects & 0xffffffffu);
    gate_release(raw);
    return epoch;
}

void shim_reopen_if_closed(uint64_t raw) {
    gate_conn *gate = gate_of(raw);
    natsConnection *conn = gate_acquire(raw);
    bool closed = conn == NULL || natsConnection_IsClosed(conn);
    gate_release(raw);
    if (!closed) return;
    pthread_rwlock_wrlock(&gate->lock);
    natsConnection_Destroy(gate->conn);
    gate->conn = NULL;
    gate->generation++;
    (void)gate_dial(gate);
    pthread_rwlock_unlock(&gate->lock);
}

/* One JetStream context per call, holding the connection until js_close. */
static natsStatus js_open(uint64_t raw, jsCtx **js) {
    natsConnection *conn = gate_acquire(raw);
    jsOptions options;
    *js = NULL;
    if (conn == NULL) return NATS_CONNECTION_CLOSED;
    natsStatus status = jsOptions_Init(&options);
    if (status == NATS_OK) {
        options.Wait = GATE_WAIT_MS;
        status = natsConnection_JetStream(js, conn, &options);
    }
    return status;
}

static void js_close(uint64_t raw, jsCtx *js) {
    jsCtx_Destroy(js);
    gate_release(raw);
}

/* Generic KV wrapper: create the named bucket if missing, otherwise open it. */
int32_t shim_kv_ensure(uint64_t raw, const char *bucket, int64_t ttl) {
    jsCtx *js = NULL;
    kvStore *kv = NULL;
    kvConfig config;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK && js_KeyValue(&kv, js, bucket) != NATS_OK) {
        status = kvConfig_Init(&config);
        if (status == NATS_OK) {
            config.Bucket = bucket;
            config.TTL = ttl;
            status = js_CreateKeyValue(&kv, js, &config);
        }
    }
    kvStore_Destroy(kv);
    js_close(raw, js);
    return (int32_t)status;
}

/* 1 when the stream is there, 0 when it is not, -1 when that cannot be told. */
int32_t shim_stream_exists(uint64_t raw, const char *name) {
    jsCtx *js = NULL;
    jsStreamInfo *info = NULL;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_GetStreamInfo(&info, js, name, NULL, NULL);
    jsStreamInfo_Destroy(info);
    js_close(raw, js);
    if (status == NATS_OK) return 1;
    return status == NATS_NOT_FOUND ? 0 : -1;
}

/* Generic file-stream wrapper; callers provide every name and limit. */
int32_t shim_stream_ensure(uint64_t raw, const char *name, const char *subject,
                           int64_t max_age, int64_t duplicate_window) {
    jsCtx *js = NULL;
    jsStreamInfo *info = NULL;
    jsStreamConfig config;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_GetStreamInfo(&info, js, name, NULL, NULL);
    if (status == NATS_NOT_FOUND) {
        status = jsStreamConfig_Init(&config);
        if (status == NATS_OK) {
            const char *subjects[1] = { subject };
            config.Name = name;
            config.Subjects = subjects;
            config.SubjectsLen = 1;
            config.Retention = js_LimitsPolicy;
            config.MaxAge = max_age;
            config.Discard = js_DiscardOld;
            config.Storage = js_FileStorage;
            config.Replicas = 1;
            config.Duplicates = duplicate_window;
            status = js_AddStream(&info, js, &config, NULL, NULL);
        }
    }
    jsStreamInfo_Destroy(info);
    js_close(raw, js);
    return (int32_t)status;
}

/* Generic confirmed publish with a caller-provided de-duplication id. */
int32_t shim_js_publish(uint64_t raw, const char *subject, const char *msg_id, const char *data) {
    jsCtx *js = NULL;
    jsPubAck *ack = NULL;
    jsPubOptions opts;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = jsPubOptions_Init(&opts);
    if (status == NATS_OK) {
        opts.MsgId = msg_id;
        opts.MaxWait = GATE_WAIT_MS;
        status = js_Publish(&ack, js, subject, data, (int)strlen(data), &opts, NULL);
    }
    jsPubAck_Destroy(ack);
    js_close(raw, js);
    return (int32_t)status;
}

/* Generic durable-consumer wrapper; policy values and all limits come from Blood. */
int32_t shim_consumer_ensure(uint64_t raw, const char *stream, const char *durable,
                             const char *filter, int deliver_policy, int ack_policy,
                             int64_t ack_wait, int64_t max_ack_pending, int64_t max_deliver) {
    jsCtx *js = NULL;
    jsConsumerInfo *info = NULL;
    jsConsumerConfig config;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_GetConsumerInfo(&info, js, stream, durable, NULL, NULL);
    if (status == NATS_NOT_FOUND) {
        status = jsConsumerConfig_Init(&config);
        if (status == NATS_OK) {
            config.Name = durable;
            config.Durable = durable;
            config.FilterSubject = filter;
            config.DeliverPolicy = (jsDeliverPolicy)deliver_policy;
            config.AckPolicy = (jsAckPolicy)ack_policy;
            config.AckWait = ack_wait;
            config.MaxAckPending = max_ack_pending;
            config.MaxDeliver = max_deliver;
            status = js_AddConsumer(&info, js, stream, &config, NULL, NULL);
        }
    }
    jsConsumerInfo_Destroy(info);
    js_close(raw, js);
    return (int32_t)status;
}

/* How many delivered messages of a consumer await their acknowledgement; -1 when that cannot be told. */
int64_t shim_consumer_ack_pending(uint64_t raw, const char *name) {
    jsCtx *js = NULL;
    jsConsumerInfo *info = NULL;
    int64_t pending = -1;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_GetConsumerInfo(&info, js, "INBOX", name, NULL, NULL);
    if (status == NATS_OK) pending = info->NumAckPending;
    else if (status == NATS_NOT_FOUND) pending = 0;
    jsConsumerInfo_Destroy(info);
    js_close(raw, js);
    return pending;
}

/*
 * MAIL-35: remove the consumer of a name without an entry and with nothing pending. Blood holds the
 * box lock of the name around this. 1 removed, 0 kept, -1 failed.
 */
int32_t shim_cleanup_idle_consumer(uint64_t raw, const char *name) {
    jsCtx *js = NULL;
    kvStore *names = NULL;
    jsConsumerInfo *info = NULL;
    kvEntry *entry = NULL;
    int32_t removed = 0;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_GetConsumerInfo(&info, js, "INBOX", name, NULL, NULL);
    if (status == NATS_OK) status = js_KeyValue(&names, js, "names");
    if (status == NATS_OK) {
        natsStatus key = kvStore_Get(&entry, names, name);
        if (key == NATS_NOT_FOUND) {
            if (info->NumPending == 0 && info->NumAckPending == 0) {
                status = js_DeleteConsumer(js, "INBOX", name, NULL, NULL);
                removed = status == NATS_OK ? 1 : 0;
            }
        } else {
            status = key;
        }
    } else if (status == NATS_NOT_FOUND && info == NULL) {
        status = NATS_OK; /* already gone */
    }
    kvEntry_Destroy(entry);
    jsConsumerInfo_Destroy(info);
    kvStore_Destroy(names);
    js_close(raw, js);
    return status == NATS_OK ? removed : -1;
}

/* Stream sequence out of $JS.ACK.<...>: the 6th token of the short form, the 8th of the long one. */
static uint64_t ack_sequence(const char *subject) {
    int tokens = 1;
    for (const char *p = subject; *p != '\0'; p++) tokens += *p == '.';
    int wanted = tokens >= 11 ? 7 : 5;
    const char *p = subject;
    for (int i = 0; i < wanted && p != NULL; i++) {
        p = strchr(p, '.');
        if (p != NULL) p++;
    }
    return p == NULL ? 0 : strtoull(p, NULL, 10);
}

/*
 * Asks the consumer of a box for one message without waiting. The answer arrives on an inbox of its
 * own, and what Blood keeps of the message is its acknowledgement subject: no nats.c object outlives
 * the call. 0 a message, 1 nothing to give, 2 failed, 3 nobody serves that consumer.
 */
int32_t shim_next(uint64_t raw, const char *name, uint8_t *out, size_t cap, uint64_t *got,
                  uint8_t *ack, size_t ack_cap, uint64_t *ack_got, uint64_t *seq) {
    natsConnection *conn = gate_acquire(raw);
    natsSubscription *sub = NULL;
    natsInbox *inbox = NULL;
    natsMsg *msg = NULL;
    char subject[128];
    static const char request[] = "{\"batch\":1,\"no_wait\":true}";
    int32_t result = 2;
    size_t len = strlen(name);
    if (conn == NULL || len > 64) goto done;
    static const char prefix[] = "$JS.API.CONSUMER.MSG.NEXT.INBOX.";
    memcpy(subject, prefix, sizeof(prefix) - 1);
    memcpy(subject + sizeof(prefix) - 1, name, len + 1);
    natsStatus status = natsInbox_Create(&inbox);
    if (status == NATS_OK) status = natsConnection_SubscribeSync(&sub, conn, inbox);
    if (status == NATS_OK)
        status = natsConnection_PublishRequest(conn, subject, inbox, request, (int)sizeof(request) - 1);
    if (status == NATS_OK) status = natsSubscription_NextMsg(&msg, sub, GATE_WAIT_MS);
    if (status == NATS_NO_RESPONDERS) {
        result = 3;
        goto done;
    }
    if (status != NATS_OK) goto done;
    const char *reply = natsMsg_GetReply(msg);
    if (reply == NULL || strncmp(reply, "$JS.ACK.", 8) != 0) {
        result = 1; /* a status answer: no messages, or as many as may be unacknowledged */
        goto done;
    }
    int data = natsMsg_GetDataLength(msg);
    size_t reply_len = strlen(reply);
    if (data < 0 || (size_t)data > cap || reply_len > ack_cap) {
        (void)natsConnection_PublishString(conn, reply, "+ACK"); /* cannot be a message of ours (MAIL-44) */
        goto done;
    }
    memcpy(out, natsMsg_GetData(msg), (size_t)data);
    *got = (uint64_t)data;
    memcpy(ack, reply, reply_len);
    *ack_got = (uint64_t)reply_len;
    *seq = ack_sequence(reply);
    result = 0;
done:
    natsMsg_Destroy(msg);
    natsSubscription_Destroy(sub);
    natsInbox_Destroy(inbox);
    gate_release(raw);
    return result;
}

/*
 * MAIL-25: the acknowledgement of a read, sent before the read is answered, so that NATS has it by
 * then. MAIL-26 needs no confirmation: a failure or a late reply is ignored.
 */
void shim_ack_confirmed(uint64_t raw, const char *subject) {
    natsConnection *conn = gate_acquire(raw);
    natsMsg *reply = NULL;
    if (conn != NULL) (void)natsConnection_RequestString(&reply, conn, subject, "+ACK", 500);
    natsMsg_Destroy(reply);
    gate_release(raw);
}

/* MAIL-26: no confirmation is awaited; a lost acknowledgement is repeated at the next redelivery. */
void shim_ack(uint64_t raw, const char *subject) {
    natsConnection *conn = gate_acquire(raw);
    if (conn != NULL) (void)natsConnection_PublishString(conn, subject, "+ACK");
    gate_release(raw);
}

int32_t shim_kv_put(uint64_t raw, const char *bucket, const char *key, const char *value) {
    jsCtx *js = NULL;
    kvStore *kv = NULL;
    uint64_t revision = 0;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_KeyValue(&kv, js, bucket);
    if (status == NATS_OK) status = kvStore_PutString(&revision, kv, key, value);
    kvStore_Destroy(kv);
    js_close(raw, js);
    return (int32_t)status;
}

/* 0 found, 1 the key is absent, 2 the store failed (a missing bucket included). */
int32_t shim_kv_get(uint64_t raw, const char *bucket, const char *key, uint8_t *out, size_t cap,
                    uint64_t *got, uint64_t *revision) {
    jsCtx *js = NULL;
    kvStore *kv = NULL;
    kvEntry *entry = NULL;
    int32_t result = 2;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_KeyValue(&kv, js, bucket);
    if (status == NATS_OK) {
        status = kvStore_Get(&entry, kv, key);
        if (status == NATS_NOT_FOUND) result = 1;
    }
    if (status == NATS_OK) {
        int len = kvEntry_ValueLen(entry);
        if (len >= 0 && (size_t)len <= cap) {
            if (len > 0) memcpy(out, kvEntry_Value(entry), (size_t)len);
            *got = (uint64_t)len;
            *revision = kvEntry_Revision(entry);
            result = 0;
        }
    }
    kvEntry_Destroy(entry);
    kvStore_Destroy(kv);
    js_close(raw, js);
    return result;
}

int32_t shim_kv_update(uint64_t raw, const char *bucket, const char *key, const char *value, uint64_t revision) {
    jsCtx *js = NULL;
    kvStore *kv = NULL;
    uint64_t next_revision = 0;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_KeyValue(&kv, js, bucket);
    if (status == NATS_OK) status = kvStore_UpdateString(&next_revision, kv, key, value, revision);
    kvStore_Destroy(kv);
    js_close(raw, js);
    return (int32_t)status;
}

int32_t shim_kv_create(uint64_t raw, const char *bucket, const char *key, const char *value) {
    jsCtx *js = NULL;
    kvStore *kv = NULL;
    uint64_t revision = 0;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_KeyValue(&kv, js, bucket);
    if (status == NATS_OK) status = kvStore_CreateString(&revision, kv, key, value);
    kvStore_Destroy(kv);
    js_close(raw, js);
    return (int32_t)status;
}

/* Listings have no size limit, so they are handed over one name at a time. */
typedef struct {
    char **items;
    int count;
} gate_list;

static uint64_t list_copy(char *const *items, int count) {
    gate_list *list = calloc(1, sizeof(*list));
    if (list == NULL) return 0;
    list->items = calloc(count > 0 ? (size_t)count : 1, sizeof(char *));
    if (list->items == NULL) {
        free(list);
        return 0;
    }
    for (; list->count < count; list->count++) {
        size_t len = strlen(items[list->count]) + 1;
        char *copy = malloc(len);
        if (copy == NULL) break;
        memcpy(copy, items[list->count], len);
        list->items[list->count] = copy;
    }
    return (uint64_t)(uintptr_t)list;
}

/* The keys of a bucket as a list handle; 0 when they cannot be listed. */
uint64_t shim_kv_keys(uint64_t raw, const char *bucket) {
    jsCtx *js = NULL;
    kvStore *kv = NULL;
    kvKeysList keys = {0};
    uint64_t list = 0;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_KeyValue(&kv, js, bucket);
    if (status == NATS_OK) {
        status = kvStore_Keys(&keys, kv, NULL);
        if (status == NATS_OK) list = list_copy(keys.Keys, keys.Count);
        else if (status == NATS_NOT_FOUND) list = list_copy(NULL, 0);
    }
    kvKeysList_Destroy(&keys);
    kvStore_Destroy(kv);
    js_close(raw, js);
    return list;
}

/* The consumers of the mail stream as a list handle; 0 when they cannot be listed. */
uint64_t shim_consumer_names(uint64_t raw) {
    jsCtx *js = NULL;
    jsConsumerNamesList *names = NULL;
    uint64_t list = 0;
    natsStatus status = js_open(raw, &js);
    if (status == NATS_OK) status = js_ConsumerNames(&names, js, "INBOX", NULL, NULL);
    if (status == NATS_OK) list = list_copy(names->List, names->Count);
    else if (status == NATS_NOT_FOUND) list = list_copy(NULL, 0);
    if (names != NULL) jsConsumerNamesList_Destroy(names);
    js_close(raw, js);
    return list;
}

uint64_t shim_list_len(uint64_t handle) { return (uint64_t)((gate_list *)(uintptr_t)handle)->count; }

/* 0 and the item, or 1 when it does not fit. */
int32_t shim_list_at(uint64_t handle, uint64_t index, uint8_t *out, size_t cap, uint64_t *got) {
    gate_list *list = (gate_list *)(uintptr_t)handle;
    if (index >= (uint64_t)list->count) return 1;
    size_t len = strlen(list->items[index]);
    if (len > cap) return 1;
    memcpy(out, list->items[index], len);
    *got = (uint64_t)len;
    return 0;
}

void shim_list_free(uint64_t handle) {
    gate_list *list = (gate_list *)(uintptr_t)handle;
    for (int i = 0; i < list->count; i++) free(list->items[i]);
    free(list->items);
    free(list);
}

/* The last resort of MAIL-45: what is in NATS stays, so leaving in the middle of a call loses nothing. */
void shim_exit(int32_t code) { _exit(code); }
