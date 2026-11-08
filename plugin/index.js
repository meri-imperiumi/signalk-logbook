const CircularBuffer = require('circular-buffer');
const Log = require('./Log');
const resolveAgo = require('./ago');
const { newEntryFromBody } = require('./newEntry');
const { processTriggers, processHourly } = require('./triggers');
const { processNotification, sweepNotifications, buildConfig } = require('./notifications');
const { createLogentriesProvider } = require('./provider');
const { createPlotterExtensionProvider } = require('./plotterExtension');
const { createResourceNotifier } = require('./deltas');
const openAPI = require('../schema/openapi.json');

function parseJwt(token) {
  if (!token) {
    return {};
  }
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
}

function sendDelta(app, plugin, time, path, value) {
  app.handleMessage(plugin.id, {
    context: `vessels.${app.selfId}`,
    updates: [
      {
        source: {
          label: plugin.id,
        },
        timestamp: time.toISOString(),
        values: [
          {
            path,
            value,
          },
        ],
      },
    ],
  });
}
function sendCrewNames(app, plugin) {
  const { configuration } = app.readPluginOptions();
  if (!configuration) {
    return;
  }
  sendDelta(app, plugin, new Date(), 'communication.crewNames', configuration.crewNames || []);
}

module.exports = (app) => {
  const plugin = {};
  let unsubscribes = [];
  let interval;

  plugin.id = 'signalk-logbook';
  plugin.name = 'Logbook';
  plugin.description = 'Semi-automatic electronic logbook for sailing vessels';

  const setStatus = app.setPluginStatus || app.setProviderStatus;

  // The paths we want to listen and collect data for
  const paths = [
    'navigation.state', // Under way/stopped
    'navigation.datetime', // Current time, for automated hourly entries
    'navigation.position',
    'navigation.gnss.type',
    'navigation.headingTrue',
    'navigation.courseOverGroundTrue',
    'navigation.speedThroughWater',
    'navigation.speedOverGround',
    'navigation.log',
    'navigation.course.nextPoint',
    'environment.outside.pressure',
    'environment.time.timezoneOffset', // Ship's time, from signalk-ships-time
    'environment.wind.directionTrue',
    'environment.wind.speedOverGround',
    'environment.water.seaStateValue',
    'environment.water.swell.state',
    'environment.outside.cloudCover',
    'environment.outside.visibility',
    'propulsion.*.state',
    'propulsion.*.runTime',
    'sails.inventory.*',
    'steering.autopilot.state',
    'communication.crewNames',
    'communication.skipperName',
    'communication.vhf.channel',
    'notifications.*',
    'watch.current',
  ];

  // We keep 15min of past state to allow slight backdating of entries
  const buffer = new CircularBuffer(16);

  let log;
  let state = {};
  // True once the logentries resource provider is registered: only then
  // can there be resources.logentries subscribers to serve with deltas.
  let resourcesActive = false;
  // True between plugin.start and plugin.stop: gates plotter extension
  // discovery, so a stopped plugin's button vanishes from the plotter.
  let running = false;
  // The plotterExtensions provider registers at most once per plugin
  // instance — a restart (stop+start on a config save) must not
  // double-register.
  let plotterProviderRegistered = false;
  const episodes = new Map();
  let notificationConfig = buildConfig({});
  // Deltas are processed strictly one at a time via this chain. Without
  // serialization, overlapping deltas would each read stale `state` (trigger
  // state updates only apply after the async log write resolves) and re-fire
  // triggers, producing duplicate log entries.
  let deltaChain = Promise.resolve();

  /**
   * Register the `logentries` resource provider. The resources API is an
   * addition, not a dependency: when the running server has no resources
   * API, or the type is already claimed by another provider, the rest of
   * the plugin (v1 routes, triggers, UI) keeps working unchanged.
   */
  function registerLogentriesProvider() {
    if (typeof app.registerResourceProvider !== 'function') {
      app.debug('Server has no resources API; logentries provider not registered');
      return;
    }
    // Live-state snapshot for the buffer enrichment tier, mirroring how
    // v1 POST /logs resolves `ago` against the circular buffer.
    const bufferLookup = (atMs, now) => {
      const minutesBack = Math.max(0, Math.floor((now - atMs) / 60000));
      if (buffer.size() > minutesBack) {
        return buffer.get(minutesBack);
      }
      return {
        ...state,
      };
    };
    const enginePaths = () => Object.keys(state)
      .filter((key) => key.match(/^propulsion\.[^.]+\.runTime$/));
    try {
      const methods = createLogentriesProvider({
        app,
        log,
        bufferLookup,
        enginePaths,
        providerId: plugin.id,
      });
      app.registerResourceProvider({ type: 'logentries', methods });
      resourcesActive = true;
    } catch (err) {
      app.error(`Failed to register logentries resource provider: ${err.message}`);
    }
  }

  /**
   * Register the read-only `plotterExtensions` provider that puts the
   * new-entry button and window into chart plotters such as
   * Freeboard-SK. Like the logentries provider it is skipped on servers
   * without the resource provider registry; registration happens after
   * migrations so it comes up with the rest of the resources surface.
   */
  function registerPlotterExtensionProvider() {
    if (plotterProviderRegistered) {
      return;
    }
    if (typeof app.registerResourceProvider !== 'function') {
      app.debug('Server has no resource provider registry; chart plotter extension not registered');
      return;
    }
    app.registerResourceProvider({
      type: 'plotterExtensions',
      methods: createPlotterExtensionProvider({
        providerId: plugin.id,
        isRunning: () => running,
      }),
    });
    plotterProviderRegistered = true;
  }

  plugin.start = () => {
    log = new Log(app.getDataDirPath());
    // Internal writes (triggers, hourly entries, notifications, v1 routes)
    // bypass the resource provider, so they emit their own
    // resources.logentries deltas; the provider's own writes are deltified
    // by the server.
    log.setChangeListener(createResourceNotifier(app, plugin.id, () => resourcesActive));
    const options = app.readPluginOptions();
    notificationConfig = buildConfig((options && options.configuration) || {});
    episodes.clear();

    // Storage migrations gate the start of the logbook: with an up-to-date
    // .migration.json state file the check is one small read and the
    // resource provider registers immediately, so the webapp never sees a
    // 404 for the resources API. Only a storage with pending migrations
    // (first start after an upgrade, a new migration version, a deleted
    // state file) delays registration — with progress reported in the
    // plugin status — because entries are not id-addressable resources
    // until their migration has run. Exposed as plugin.ready so hosts and
    // tests can await the startup; it never rejects.
    plugin.ready = log.migrate({
      onProgress: setStatus,
    })
      .then(() => {
        registerLogentriesProvider();
        registerPlotterExtensionProvider();
        setStatus('Waiting for updates');
      })
      .catch((err) => {
        app.error(`Logbook migration failed: ${err.message}`);
        app.setPluginError(`Logbook migration failed: ${err.message}`);
      });

    const subscription = {
      context: 'vessels.self',
      subscribe: paths.map((p) => ({
        path: p,
        period: 1000,
      })),
    };
    app.subscriptionmanager.subscribe(
      subscription,
      unsubscribes,
      (subscriptionError) => {
        app.error(`Error:${subscriptionError}`);
      },
      (delta) => {
        if (!delta.updates) {
          return;
        }
        const processDelta = () => delta.updates.reduce((prev, u) => prev.then(() => {
          if (!u.values) {
            return Promise.resolve();
          }
          return u.values.reduce((
            previousPromise,
            v,
          ) => previousPromise.then(() => (
            v.path.startsWith('notifications.')
              ? processNotification(
                v.path,
                v.value,
                state,
                episodes,
                log,
                app,
                notificationConfig,
                Date.now(),
              )
              : processTriggers(v.path, v.value, state, log, app)
          )
            .then((stateUpdates) => {
              if (!stateUpdates) {
                return;
              }
              // Trigger wants to write state
              Object.keys(stateUpdates).forEach((key) => {
                state[key] = stateUpdates[key];
              });
            }, (err) => {
              app.setPluginError(`Failed to store entry: ${err.message}`);
            })
            .then(() => {
              if (u.$source === 'signalk-logbook.XX' && v.path !== 'communication.crewNames') {
                // Don't store our reports into state
                return;
              }
              // Copy new value into state
              state[v.path] = v.value;
            })), Promise.resolve());
        }), Promise.resolve());

        // Queue this delta behind any in-flight one so the shared `state`
        // object is never mutated concurrently by two triggers.
        deltaChain = deltaChain
          .then(processDelta)
          .catch((err) => {
            app.error(`Failed processing delta: ${err.message}`);
          });
      },
    );

    interval = setInterval(() => {
      // Save old state to buffer
      if (!state.datetime) {
        state.datetime = new Date().toISOString();
      }
      // How many minutes within the hour do we consider be the "hour entry"?
      const hourlyWindow = 1;
      if (new Date(state.datetime).getMinutes() === hourlyWindow && buffer.size() > hourlyWindow) {
        // Store hourly log entry
        const hourlyState = buffer.get(hourlyWindow);
        processHourly(hourlyState, log, app, hourlyWindow)
          .catch((err) => {
            app.setPluginError(`Failed to store entry: ${err.message}`);
          });
        sendCrewNames(app, plugin);
      }
      buffer.enq(state);
      sweepNotifications(episodes, state, log, app, notificationConfig, Date.now())
        .catch((err) => {
          app.setPluginError(`Failed to store notification entry: ${err.message}`);
        });
      // We can keep a clone of the previous values
      state = {
        ...state,
        datetime: null,
      };
    }, 60000);

    app.registerPutHandler('vessels.self', 'communication.crewNames', (ctx, path, value, cb) => {
      if (!Array.isArray(value)) {
        return {
          state: 'COMPLETED',
          statusCode: 400,
          message: 'crewNames must be an array',
        };
      }
      const faulty = value.findIndex((v) => typeof v !== 'string');
      if (faulty !== -1) {
        return {
          state: 'COMPLETED',
          statusCode: 400,
          message: 'Each crewName must be a string',
        };
      }
      let { configuration } = app.readPluginOptions();
      if (!configuration) {
        configuration = {};
      }
      configuration.crewNames = value;
      app.savePluginOptions(configuration, (err) => {
        if (err) {
          cb({
            state: 'COMPLETED',
            statusCode: 500,
            message: err.message,
          });
          return;
        }
        sendCrewNames(app, plugin);
        cb({
          state: 'COMPLETED',
          statusCode: 200,
        });
      });
      return {
        state: 'PENDING',
      };
    });
    sendCrewNames(app, plugin);
    running = true;
  };

  plugin.registerWithRouter = (router) => {
    // The v1 /logs routes are deprecated in favor of the logentries
    // resources API (/signalk/v2/api/resources/logentries). They stay for
    // as long as installed plugins call them (behavior freeze), but are
    // registered at the same access levels the resources API enforces so
    // both surfaces behave identically: GETs at readonly, writes at
    // readwrite. On servers without router.access the routes fall back to
    // the plugin router's admin-only default (safe).
    const hasAccess = typeof router.access === 'function';
    const read = hasAccess ? router.access('readonly') : router;
    const write = hasAccess ? router.access('readwrite') : router;

    const DEPRECATION_LINK = '<https://github.com/meri-imperiumi/signalk-logbook/blob/main/docs/logentries-resource.md>; rel="deprecation"';

    function v1Route(handler) {
      return (req, res, next) => {
        // Not user-facing spam: lets operators identify which installed
        // plugins still call the deprecated surface
        app.debug(`Deprecated v1 log API: ${req.method} ${req.originalUrl || req.url}`);
        res.set('Deprecation', 'true');
        res.set('Link', DEPRECATION_LINK);
        handler(req, res, next);
      };
    }

    function handleError(error, res) {
      if (error.code === 'ENOENT') {
        res.sendStatus(404);
        return;
      }
      if (error.stack && error.message) {
        app.debug(error.stack);
        res.status(400);
        res.send({
          message: error.stack,
        });
        return;
      }
      app.debug(error.message);
      res.sendStatus(500);
    }
    read.get('/logs', v1Route((req, res) => {
      res.contentType('application/json');
      log.listDates()
        .then((dates) => {
          res.send(JSON.stringify(dates));
        }, (e) => handleError(e, res));
    }));
    write.post('/logs', v1Route((req, res) => {
      res.contentType('application/json');
      let stats;
      let author = '';
      if (req.cookies && req.cookies.JAUTHENTICATION) {
        author = parseJwt(req.cookies.JAUTHENTICATION).id;
      }
      if (!req.body.datetime) {
        // Default to 0 (most recent sample) when `ago` is missing/invalid —
        // otherwise buffer.get(undefined) throws and 500s the request.
        const ago = resolveAgo(req.body.ago);
        if (ago > buffer.size()) {
          // We don't have history that far, sadly
          res.sendStatus(404);
          return;
        }
        if (buffer.size() > 0) {
          stats = buffer.get(ago);
        } else {
          stats = {
            ...state,
          };
        }
      }
      let data;
      try {
        data = newEntryFromBody(req.body, stats, author);
      } catch (e) {
        handleError(e, res);
        return;
      }
      const shouldSendSeaState = !req.body.datetime
        && req.body.observations
        && !Number.isNaN(Number(req.body.observations.seaState));
      if (shouldSendSeaState) {
        sendDelta(
          app,
          plugin,
          new Date(data.datetime),
          'environment.water.swell.state',
          data.observations.seaState,
        );
      }
      // TODO: Send delta on manually entered position?
      const dateString = new Date(data.datetime).toISOString().substr(0, 10);
      log.appendEntry(dateString, data)
        .then(() => {
          setStatus(`Manual log entry: ${req.body.text}`);
          res.sendStatus(201);
        }, (e) => handleError(e, res));
    }));
    read.get('/logs/:date', v1Route((req, res) => {
      res.contentType('application/json');
      log.getDate(req.params.date)
        .then((date) => {
          res.send(JSON.stringify(date));
        }, (e) => handleError(e, res));
    }));
    read.get('/logs/:date/:entry', v1Route((req, res) => {
      res.contentType('application/json');
      if (req.params.entry.substr(0, 10) !== req.params.date) {
        res.sendStatus(404);
        return;
      }
      log.getEntry(req.params.entry)
        .then((entry) => {
          res.send(JSON.stringify(entry));
        }, (e) => handleError(e, res));
    }));
    write.put('/logs/:date/:entry', v1Route((req, res) => {
      res.contentType('application/json');
      if (req.params.entry.substr(0, 10) !== req.params.date) {
        res.sendStatus(404);
        return;
      }
      const entry = {
        ...req.body,
      };
      let author = '';
      if (req.cookies && req.cookies.JAUTHENTICATION) {
        author = parseJwt(req.cookies.JAUTHENTICATION).id;
      }
      if (author && !entry.author) {
        entry.author = author;
      }
      log.writeEntry(entry)
        .then(() => {
          res.sendStatus(200);
        }, (e) => handleError(e, res));
    }));
    write.delete('/logs/:date/:entry', v1Route((req, res) => {
      if (req.params.entry.substr(0, 10) !== req.params.date) {
        res.sendStatus(404);
        return;
      }
      log.deleteEntry(req.params.entry)
        .then(() => {
          res.sendStatus(204);
        }, (e) => handleError(e, res));
    }));
  };

  plugin.stop = () => {
    running = false;
    unsubscribes.forEach((f) => f());
    unsubscribes = [];
    clearInterval(interval);
    episodes.clear();
  };

  plugin.schema = {
    type: 'object',
    properties: {
      crewNames: {
        type: 'array',
        default: [],
        title: 'Crew list',
        items: {
          type: 'string',
        },
      },
      displayTimeZone: {
        type: 'string',
        default: 'UTC',
        title: 'Time zone to display log entries in',
        description: 'Entries are always stored in UTC. Ship\'s time comes from the environment.time.timezoneOffset path published by signalk-ships-time',
        oneOf: [
          { const: 'UTC', title: 'UTC' },
          { const: 'ship', title: "Ship's time" },
        ],
      },
      mapTrackInterval: {
        type: 'integer',
        default: 300,
        minimum: 1,
        title: 'Map track interval (seconds)',
        description: 'Position sampling interval for the map. Smaller values show more detail but load more history data. This does not change GPS recording or automatic log entry frequency.',
      },
      logNotifications: {
        type: 'boolean',
        default: true,
        title: 'Automatically log notifications (alarms and warnings)',
      },
      notificationMinLevel: {
        type: 'string',
        default: 'warn',
        title: 'Minimum notification level to log',
        oneOf: [
          { const: 'alert', title: 'Alert' },
          { const: 'warn', title: 'Warning' },
          { const: 'alarm', title: 'Alarm' },
          { const: 'emergency', title: 'Emergency' },
        ],
      },
      notificationDebounceMinutes: {
        type: 'number',
        default: 5,
        title: 'Minutes a notification must stay clear before it is logged as resolved',
      },
      notificationExcludePaths: {
        type: 'array',
        default: [],
        title: 'Notification paths to ignore (prefix match, e.g. navigation.gnss)',
        items: {
          type: 'string',
        },
      },
      logNotificationClears: {
        type: 'boolean',
        default: true,
        title: 'Also log when a notification clears',
      },
      logHeadingChanges: {
        type: 'boolean',
        default: false,
        title: 'Log major heading changes',
      },
    },
  };

  plugin.getOpenApi = () => openAPI;

  return plugin;
};

module.exports.PLOTTER_EXTENSION = require('./plotterExtension').PLOTTER_EXTENSION;
