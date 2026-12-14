require 'xcodeproj'

project_path, source_path, fixture_path = ARGV
project = Xcodeproj::Project.open(project_path)
app = project.targets.find { |target| target.name == 'MermaideCompanion' }
raise 'Missing isolated companion application target' unless app
previous = project.targets.find { |target| target.name == 'CompanionUITests' }
previous.remove_from_project if previous
target = project.new_target(:ui_test_bundle, 'CompanionUITests', :ios, '16.4')
target.add_dependency(app)
target.add_system_framework('XCTest')
group = project.main_group.new_group('Companion QA')
target.source_build_phase.add_file_reference(group.new_file(source_path))
target.resources_build_phase.add_file_reference(group.new_file(fixture_path))
target.build_configurations.each do |configuration|
  configuration.build_settings.merge!({
    'PRODUCT_BUNDLE_IDENTIFIER' => 'org.mermaide.companion.uitests',
    'PRODUCT_NAME' => 'CompanionUITests',
    'GENERATE_INFOPLIST_FILE' => 'YES',
    'SWIFT_VERSION' => '5.0',
    'TEST_TARGET_NAME' => 'MermaideCompanion',
    'CODE_SIGN_STYLE' => 'Manual',
    'CODE_SIGN_IDENTITY' => '-',
    'DEVELOPMENT_TEAM' => '',
    'FRAMEWORK_SEARCH_PATHS' => ['$(inherited)', '$(PLATFORM_DIR)/Developer/Library/Frameworks'],
    'LD_RUNPATH_SEARCH_PATHS' => ['$(inherited)', '@executable_path/Frameworks', '@loader_path/Frameworks'],
  })
end
project.save
scheme = Xcodeproj::XCScheme.new
scheme.add_build_target(app)
scheme.add_build_target(target)
scheme.add_test_target(target)
scheme.set_launch_target(app)
scheme.test_action.build_configuration = 'Release'
scheme.save_as(project_path, 'CompanionQA', true)
