# Runs the GitHub Actions file that `snapshot schedule` prints, step by step, the way GitHub would: ruby
# scripts/run-printed-workflow.rb <printed file> <this version's .tgz>. Secrets come from this process's environment.
# Only one thing is swapped: the published package for the .tgz, which isn't on npm yet.
require 'yaml'
require 'tempfile'
file, tgz = ARGV
flow = YAML.safe_load(File.read(file))
on = flow['on'] || flow[true] # YAML 1.1 reads a bare "on" as true
abort 'no schedule' unless on['schedule'][0]['cron'] =~ /\A\d+ \d+ \* \* \*\z/ && on.key?('workflow_dispatch')
steps = flow['jobs']['backup']['steps']
ran = 0
steps.each do |s|
  next if s['uses'] # setup-node: this job already ran the same one
  run = s['run']
  if run.include?('npm install -g @priberry/snapshot@')
    run = run.sub(/@priberry\/snapshot@\S+/, tgz)
  end
  env = (s['env'] || {}).to_h do |k, v|
    [k, v.to_s.gsub(/\$\{\{ secrets\.(\w+) \}\}/) { ENV["SECRET_#{$1}"].to_s }]
  end
  env['GITHUB_EVENT_NAME'] = 'workflow_dispatch' # as when the owner presses Run workflow, so the restore test runs too
  abort "an expression this script can't fill in: #{run}" if (run + env.values.join).include?('${{')
  puts "::group::#{s['name']}"
  Tempfile.create(['step', '.sh']) do |f|
    f.write(run); f.flush
    ok = system(env, 'bash', '-e', f.path)
    puts '::endgroup::'
    abort "FAILED: #{s['name']}" unless ok
  end
  ran += 1
end
abort "ran only #{ran} steps" unless ran == 3
puts 'the printed workflow works'
