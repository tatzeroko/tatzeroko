/**
 * The plugin for editors that cannot call `configurePlugin`: it takes its
 * declarations from the language server over the typings channel, and keeps
 * virtual files out of answers the editor could not open.
 *
 * tsserver loads a plugin by package name, so such an editor loads a module of
 * its own that calls this:
 *
 *     module.exports = require("@tatzeroko/typescript-plugin/standalone")({
 *         session: "my-editor:/path/to/workspace",
 *     });
 *
 * and gives the language server the same session in its `typingsChannel`
 * initialization option. On Windows both are also given the same `secret`
 * (see `ChannelOptions`). VS Code loads the package itself, never this.
 */
import type * as ts from "typescript/lib/tsserverlibrary";
import type { ChannelOptions } from "./channel/protocol";
import { createSubscriber } from "./channel/subscriber";

import init = require("./index");

import { decorateVirtualDefinitions } from "./virtual-definitions";
import { decorateVirtualResults } from "./virtual-results";

const standalone = (options: ChannelOptions) => {
	// Outside the factory, which tsserver calls once per project: one
	// subscription serves them all, as their declarations are one store.
	let isSubscribed = false;
	const decorated = new WeakSet<ts.server.Project>();

	return (modules: { typescript: typeof ts }) => {
		const plugin = init(modules);

		return {
			create(info: ts.server.PluginCreateInfo): ts.LanguageService {
				const service = plugin.create(info);
				if (!decorated.has(info.project)) {
					decorated.add(info.project);
					decorateVirtualResults(service);
					decorateVirtualDefinitions(service, (file) =>
						info.serverHost.readFile(file),
					);
				}
				if (!isSubscribed) {
					isSubscribed = true;
					createSubscriber(options, {
						onProjects: (projects) =>
							plugin.onConfigurationChanged({ projects }),
						log: (message) => info.project.projectService.logger.info(message),
					});
				}
				return service;
			},
		};
	};
};

export = standalone;
